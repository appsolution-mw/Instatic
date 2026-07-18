# Localization

Multi-language sites: locale configuration, per-row translation overrides, prefix-based routing, per-locale publishing, and hreflang/sitemap SEO.

Instatic renders one page tree per page — there is no per-locale copy of the tree. A locale's content is a sparse **override layer** resolved on top of the primary (default-locale) content at read time. Structure (which nodes exist, their order, their children) always comes from the primary tree; only prop values, slugs, cell values, and SEO fields can be overridden per locale.

---

## TL;DR

- Locale config lives in `SiteSettings.localization` (`LocalizationSettings`: `defaultLocale` + `locales[]`) plus `SiteSettings.siteUrl` (absolute origin, required for hreflang/sitemap). Source of truth: `src/core/page-tree/siteSettings.ts`.
- `resolveSiteLocales(settings)` is the one normalizer every consumer (router, publisher, bake, editor) calls — always returns at least one locale, default first with `basePath: ''`.
- Per-row translations live in `RowLocalizations` (`data_rows.localizations_json` / `data_row_versions.localizations_json`, migration `021_row_localizations`) — a sparse `{ [localeCode]: { slug?, cells?, tree?, seo?, sourceHash? } }` map. Source of truth: `src/core/page-tree/localizations.ts`.
- One resolution engine, `src/core/page-tree/localize.ts`, backs every surface: `localizePage`, `localizeCells`, `localizedPageSlug`, `localizedRowSlug`, `hasLocaleTranslation`. Nothing else re-implements fallback semantics.
- Routing is **host-aware, then path-prefix**: `resolveRequestLocale` (`server/publish/localeRouting.ts`) first checks whether the request host equals a published secondary locale's configured `domain` (short-circuits, path untouched); otherwise it strips a matched, published locale's `basePath` from the pathname. A domain locale reached at its main-host prefix path 301s to its own domain (query preserved) once `siteUrl` is set. See "Domain routing" below.
- A `fallback: 'hide'` secondary locale 404s any page/row it has no translation entry for; `fallback: 'primary'` serves the primary content at the localized URL instead.
- A full publish bakes Layer A artefacts **once per published locale** under `current/<basePath>/...` (default locale unprefixed at the root); a **domain locale** additionally gets its own `<basePath>/sitemap.xml` (main-host-only URLs stay in the root `sitemap.xml`), both baked once, when `siteUrl` is set, with `<xhtml:link>` hreflang alternates.
- Layer C hole fragments carry the requesting locale via `data-instatic-locale` → `&locale=` on the fetch URL; omitted entirely for the default locale (zero-diff invariant).
- Editor translation UI is built: a canvas locale switcher, secondary-locale overlay rendering + write redirection, per-node override reset, a per-locale slug/SEO dialog, Site Explorer status badges (Site editor), and a per-entry locale editor with per-row status chips in the entry list (Content workspace). Structural edits (paste, componentize, whole-site import) and the AI agent's write tools are gated in translation mode, and the in-editor preview renders the localized page. See "Editor translation model" and "Admin UI".
- Translation status is registry-free core: `isTranslatableProp` / `isTranslatableDataField` decide what translates; `translatableSourceHash` / `translatableRowSourceHash` stamp a primary-content fingerprint; `translationStatusFor` derives `missing` / `current` / `outdated`. Source of truth: `src/core/page-tree/translationStatus.ts`.
- **AI-assisted translation is built.** One structured model call (`runStructured`, `server/ai/structured/`) translates a page's or row's translatable surface in `missing` or `all` mode and returns a `LocaleContentOverride` patch (translated keys + `sourceHash` only) that merges via the shared `mergeLocaleOverridePatch` rule. Exposed through `POST /admin/api/cms/translate` (per-target, return or server apply) and a leader-locked bulk-run scheduler (`translation_runs` table, migration `022`) for whole-site background runs. UI entry points: the canvas `LocaleSwitcher` and `LocalizePageDialog` (Site editor), a "Translate entry" button (Content workspace), and per-locale bulk controls in Settings → Languages. See "AI-assisted translation".
- Admin UI: Settings → Languages (`src/admin/modals/Settings/sections/LanguagesSection.tsx`) manages `localization.locales` (including per-locale `domain` with client-side format/collision validation) and per-locale bulk translation; Settings → General has the `siteUrl` field.
- **Domain routing (Phase 4) is built.** A published secondary locale's `domain` serves that locale at its own host root; the router, hreflang/locale-nav hrefs, per-domain sitemaps, and the public-form CSRF gate are all host-aware. See "Domain routing".
- Not yet built: changing the default locale via UI, per-string translation diffing, `<link rel="canonical">`. See "Roadmap".

---

## Locale model

### Site-level config — `SiteSettings.localization`

```ts
// src/core/page-tree/siteSettings.ts
export interface LocaleConfig {
  code: string                          // BCP-47 tag: "de", "en", "fr-CH"
  label: string                         // display name
  pathPrefix?: string                   // URL segment; defaults to `code`. Ignored for the default locale.
  domain?: string                       // dedicated host for a SECONDARY locale — served at its own root (see "Domain routing")
  published: boolean                    // unpublished locales are never routed, baked, or listed
  fallback: 'primary' | 'hide'          // untranslated content: serve primary, or 404
}

export interface LocalizationSettings {
  defaultLocale: string
  locales: LocaleConfig[]
}
```

`SiteSettings` also carries `siteUrl?: string` — the published site's absolute origin, required to emit hreflang `<link>` tags and `sitemap.xml` entries (both need absolute URLs). Both fields are optional; a site with neither is a single-language site with no behavior change from pre-localization output.

A legacy top-level `language: string` field (pre-dating this feature) is no longer part of `SiteSettingsSchema`. `parseSiteSettings` tolerantly folds a persisted `language` value into an equivalent single-locale `LocalizationSettings` on read, so no old data is silently dropped — but nothing ever writes `language` again.

### The normalized locale list — `resolveSiteLocales`

```ts
export interface ResolvedLocale {
  code: string
  label: string
  basePath: string        // '' for the default locale, '/<prefix>' for secondary locales
  domain?: string
  published: boolean
  fallback: 'primary' | 'hide'
  isDefault: boolean
}

export function resolveSiteLocales(settings: SiteSettings): ResolvedLocale[]
```

Every consumer — the router, every bake path, the hreflang/sitemap builders, the hole endpoint — calls `resolveSiteLocales`, never `settings.localization` directly. Its normalization rules:

- Returns **at least one** entry, always. A site with no `localization` config resolves to a single implicit default locale (`code` from `getDefaultLocaleCode` — `localization?.defaultLocale ?? 'en'`, `basePath: ''`, `published: true`).
- The default locale is always **first**, always `basePath: ''`, and always `published: true` (its `LocaleConfig.published` flag, if present, is ignored — the default locale is unconditionally reachable at the site root).
- Secondary locales get `basePath: '/<pathPrefix-or-code>'` (leading/trailing slashes stripped), and their `published` / `fallback` / `domain` are taken as configured.

This is why single-locale sites are byte-identical to pre-localization output everywhere: the loop that every bake/render path runs "once per published locale" runs exactly once, with `basePath: ''`, which every locale-aware function (`localizePage`, `buildLocaleMeta`, etc.) short-circuits into a no-op for.

### Per-row override layer — `RowLocalizations`

```ts
// src/core/page-tree/localizations.ts
export interface LocaleContentOverride {
  slug?: string
  cells?: Record<string, unknown>                          // translated CMS field values, keyed by field id
  tree?: Record<string, Record<string, unknown>>            // nodeId → { propKey: value } prop-level overrides
  seo?: { title?: string; description?: string }
  sourceHash?: string                                        // hash of primary content at translation time (staleness tracking)
}

export type RowLocalizations = Record<string, LocaleContentOverride>  // keyed by locale code
```

`RowLocalizations` lives on `Page` (via `DataRow.localizations`, `src/core/data/pageFromRow.ts` maps `row.localizations → page.localizations`) and on any other `DataRow`. It is stored in `data_rows.localizations_json` and frozen into `data_row_versions.localizations_json` at publish time (migration `021_row_localizations`, additive on both dialects — see [`docs/reference/database-dialects.md`](../reference/database-dialects.md)). Every `LocaleContentOverride` field is independently optional: a translation can override only the slug, only the SEO title, only some cells, or any combination — the resolution engine treats "no entry for this locale" and "an entry with only some fields set" consistently.

`saveDataRowDraft`'s draft-cell write path only touches `localizations_json` when the caller explicitly passes `localizations` — omitting it (as every current editor save does) leaves stored translations untouched. An unconditional `?? null` write would silently wipe translations on every ordinary content save; this is guarded by a regression test (`server/repositories/data/rows/__tests__/localizations.test.ts`).

---

## The resolution engine — `src/core/page-tree/localize.ts`

One module resolves locale content everywhere — the editor canvas overlay, the publisher, the router, and the bake paths all import from it, so fallback semantics can never drift between surfaces.

| Function | Contract |
|---|---|
| `localizedRowSlug(primarySlug, localizations, localeCode, isDefault)` | The effective slug: the locale's `slug` override when it is a **non-blank, trimmed** string, else `primarySlug`. The default locale always returns `primarySlug`. This is the single slug rule — the router, every bake path, and hreflang/sitemap composition all call it (or its page-shaped delegate below), so a blank-string override can never make one surface advertise a URL another surface won't serve. |
| `localizedPageSlug(page, localeCode, isDefault)` | `localizedRowSlug(page.slug, page.localizations, localeCode, isDefault)` — the page-shaped special case. |
| `hasLocaleTranslation(localizations, localeCode)` | `true` iff `localizations?.[localeCode] !== undefined` — ANY entry at all (slug, cells, tree, seo, or any combination) counts as "translated." This is the single definition behind the `fallback: 'hide'` policy, shared by route resolution and every publish-time bake path. |
| `localizedSeo(localizations, localeCode)` | `localizations?.[localeCode]?.seo` — per-locale `{ title?, description? }` override. |
| `localizePage(page, localeCode, isDefault)` | Returns `page` unchanged for the default locale or an absent override (no allocation). Otherwise patches `props` on existing node ids from `override.tree`; overrides referencing a deleted node id are silently ignored. Structure (node existence, order, children) is **never** localized — only `localizedPageSlug`'s slug and per-node `props`. |
| `localizeCells(cells, localizations, localeCode)` | Shallow-merges `override.cells` over the primary `cells` object; returns `cells` unchanged when no override exists. |

**Structure always comes from the primary tree.** A translation cannot add, remove, or reorder nodes — only override prop values on nodes that already exist. This keeps a locale's rendered DOM shape identical to the primary page (same node ids, same nesting), which is what lets `localizePage` be applied safely even inside a hole fragment or after `composeTemplateChain` node-id rekeying (see "Publish layout" below).

---

## Routing

A request maps to a locale in one of two ways, tried in order: **host** (domain-per-locale), then **path prefix**. Both are resolved in `server/publish/localeRouting.ts` and consumed by `server/publish/publicRouter.ts`.

### `resolveRequestLocale` — `server/publish/localeRouting.ts`

```ts
export function resolveRequestLocale(
  pathname: string,
  locales: ResolvedLocale[],
  host?: string,
): { locale: ResolvedLocale; innerPath: string }
```

1. **Host match — `matchDomainLocale(host, locales)`.** When the request host equals a **published, SECONDARY** locale's configured `domain`, that locale wins outright and the path is returned **unchanged** (`innerPath === pathname`) — there is no prefix to strip, even when the domain locale also carries a `/prefix` basePath. The **default** locale is always skipped here (a `domain` configured on it is ignored): the default locale is the main site and always serves at `siteUrl`'s own root, so serving it again at a second host would create an uncanonicalized duplicate no hreflang/sitemap URL ever points at.
2. **Path-prefix match — `matchPrefixLocale`.** Iterates the locale list (skipping the default, unpublished locales, and any `basePath: ''` entry), matches `pathname` against each `basePath` as a **whole path segment** (`pathname === basePath`, `=== basePath + '/'`, or `startsWith(basePath + '/')`) — `/english` never matches a `/en` prefix.
3. **Fallback.** No match at all → the default locale, pathname untouched.

**Host normalization is strict and one-directional.** The request host is `trim().toLowerCase()` with any `:port` suffix stripped (`Example.FR:8443` matches `example.fr`); a configured `domain` is only lowercased, never port/scheme-stripped — a `domain` value that itself carries a scheme or port (`https://example.es`, `example.pt:8443`) can never equal a bare hostname and so can never match (the Languages settings UI rejects those formats at input time — see "Admin UI"). **Forwarded headers (`X-Forwarded-Host` / `X-Forwarded-Proto`) are never consulted** — callers always pass `url.hostname` / the raw `Host` header, the same discipline the CSRF layer uses.

`resolvePublicRoute` (`server/publish/publicRouter.ts`) calls `resolveRequestLocale` **first**, before any DB-backed route lookup, deriving the locale list from the latest published site snapshot (or the single implicit default when nothing has published yet). No configured domain, or a request on any other host (local dev, an unrecognized hostname, a proxy's internal name) → falls straight through to the path-prefix scan, so **path-prefix routing keeps working everywhere a domain isn't configured or doesn't match** — this is what makes `localhost:5173/fr/...` still serve the `fr` locale in dev even when `fr` is configured with a production `domain`.

### Serving a secondary locale's route

For the default locale, route resolution is byte-for-byte the pre-localization lookup (page-by-slug → row-by-route → redirect → not-found), just parameterised on the already-stripped `innerPath`.

For a secondary, published locale, `resolveSecondaryLocaleRoute` (in `publicRouter.ts`) resolves in two passes, mirrored for both pages and rows:

1. **Explicit translated slug.** Look up content whose `localizedPageSlug`/`localizedRowSlug` for this locale equals the requested inner slug. This also catches content-only translations (no slug override) at their *primary* slug — `localizedRowSlug` falls back to the primary slug when no override is set, so `/en/blog` still serves a page whose only translation is a tree/cells override.
2. **`fallback: 'hide'` gate.** `hasLocaleTranslation(localizations, locale.code)` decides whether an item with **no** translation entry at all is reachable under this locale: `fallback: 'primary'` serves the primary content at the localized URL; `fallback: 'hide'` 404s.

A page/row that has been **renamed** for a locale (an explicit, non-blank slug override different from the primary slug) is reachable only at the translated slug — its old primary slug is not a valid alias under that locale, regardless of the `fallback` policy (which governs genuinely untranslated content, not renamed content).

### 404s are locale-aware too

`renderNotFoundResponse` resolves the request's locale the same way (host, then path prefix), and serves a locale-prefixed baked `404.html` (`<basePath>/404`) before falling back to the root `/404` or a live render. The Layer B not-found cache key is locale-prefixed (`${locale.basePath}/404`) so one locale's rendered 404 body can never be served to, or evict, another locale's slot.

## Domain routing

A published SECONDARY locale with a configured `domain` serves at that host's **root** instead of its path prefix — `example.fr/about` rather than `example.com/fr/about`. This is layered entirely on top of the prefix-routing machinery above: every consumer (router, hreflang, locale nav, sitemap, form CSRF) branches on the same gate — a domain locale is simply a locale whose request/href/cache identity comes from a host instead of a `basePath`.

### One resolution per request — `renderPublicResolution`

`server/publish/publicRouter.ts` resolves `{ locale, innerPath }` from `url.pathname` **and** `url.hostname` exactly **once** per request, and threads the result into both the resolver and the Layer A/B cache keys — there is no second, independent locale resolution later in the pipeline.

- **`qualifiedPath = locale.basePath + innerPath`** is the path used for the Layer-A `readArtefact` disk read AND the Layer-B cache key (`urlPath`). For the default locale and prefix locales this is byte-identical to `url.pathname` (zero cache-key churn — a single-language or prefix-only site sees no change at all). For a domain-host request it maps `/about` → `/fr/about`, converging on the exact same per-locale artefact/cache slot the prefix form uses — this is what closes the `example.fr/about` vs `example.com/about` cache-key collision (two different visitor-facing URLs would otherwise fight over one LRU entry).
- **Zero-DB fast path stays zero-DB.** Layer A/B settings come from a DB-free `peek` of the warm snapshot memo (see "Snapshot-memo warm lifecycle" below) — a domain-host request that hits a baked artefact or a warm cache entry never touches the database, same as a prefix or default-locale request.
- **No cross-locale cache poisoning.** The cache **store** key always derives from the authoritative (not the opportunistic fast-path) locale resolution, so a cold-memo mismatch can never store a response under the wrong locale's slot.

### Canonical redirect — main-host prefix path → the locale's domain

When a domain locale is reached at its **prefix path on the canonical main host** (the host of `settings.siteUrl`) — e.g. a visitor or a stale inbound link hits `main.example.com/fr/about` where `fr` is configured with `domain: example.fr` — the router 301s to `https://example.fr/about`, preserving the query string. `domainLocaleForPrefixRequest` (`server/publish/localeRouting.ts`) gates this: it fires only when the request host normalizes to the same hostname `siteUrl` parses to AND the matched prefix locale carries a `domain`. Any other host (dev, an unrecognized hostname, the domain's own host, or no `siteUrl` configured at all) leaves the prefix path serving normally — the redirect is additive, never a hard requirement. The redirect is never cached (cheap to recompute, and caching it would risk serving a stale 301 after a domain is unconfigured).

The redirect's origin scheme is inherited from `siteUrl` (`parseCanonicalSite(siteUrl).scheme`) — there is no per-locale scheme override in this phase.

### Snapshot-memo warm lifecycle — no cold wrong-language windows

The router's host-aware fast path reads locale settings from a synchronous, DB-free `peek` of the published-snapshot memo (`peekLatestSnapshotForVersion`, `server/publish/publishedSnapshotCache.ts`). A **cold** memo (nothing peeked yet for the current publish version) has no locale settings, so it would resolve every host to the implicit single default locale — on a fully-static, all-Layer-A-hits site, a domain host could then be served the **default locale's** artefacts indefinitely, since nothing else would ever warm the memo. `warmLatestSnapshotMemo(db)` closes this at every point a cold memo could otherwise persist:

- **Boot** — `server/index.ts` calls it once, synchronously, **before** `Bun.serve` starts accepting connections.
- **Every full publish** — `publishDraftSite` warms immediately after `bumpPublishVersion()`, unconditionally (a rows-less or uploads-less publish still warms).
- **Every incremental row publish** — `publishDataRowLocked` does the same after its own version bump.
- **Every serialized version bump** (unpublish, soft-delete, table move) — `bumpPublishVersionSerialized(db)` re-warms after the bump under the publish lock, wired through a `registerPostBumpWarm` registration (`publishState.ts` ↔ `publishedSnapshotCache.ts`) rather than a direct import, which would otherwise close a `repositories/publish → publishedSnapshotCache` import cycle.

The warm is tolerant by design — a failed read is logged and never fatal to boot or a publish; the memo simply self-heals on the next live-render request (the authoritative resolution path always loads the snapshot on a `peek` miss). No runtime path — router, boot, or any of the six retraction call sites — can leave the memo cold indefinitely.

### Domain-aware hrefs — `localeOriginFor`

`src/core/publisher/hreflang.ts` exports one gate every domain-aware href composer branches on:

```ts
export function localeOriginFor(locale: ResolvedLocale, siteUrl: string | undefined): string | null
```

Returns `scheme(siteUrl)://<lowercased-domain>` for a **published, SECONDARY** locale with a configured `domain`, when `siteUrl` is a parseable http(s) URL — `null` otherwise (no `domain`, the **default** locale regardless of any `domain` value, or an unparseable/missing `siteUrl`). This is the single source every consumer below reads:

- **hreflang alternates** (`pageAlternateHref` / `rowAlternateHref`) — a domain locale's alternate is `origin + '/' + path` (no `basePath` — the domain serves at its root); everything else is unchanged (`siteUrl + basePath + path`).
- **`base.locale-switcher` nav** (`buildLocaleNav` / `localeHref`, `src/core/publisher/localeNav.ts`) — relative same-host hrefs by default; the exception is a domain locale, which lives on a different host and so needs an absolute href in either direction:
  - target is a domain locale → always absolute `scheme://domain + path` (no `basePath`);
  - target is a prefix/default locale AND the **current render** is on a domain locale's host → absolute `siteUrl + basePath + path` back to the main host (a relative link would resolve against the wrong host and 404 or serve the wrong locale, since the router host-matches the domain locale first);
  - both target and current locale are on the main host → relative `basePath + path`, byte-identical to prefix-only behavior;
  - no `siteUrl` configured → everything stays relative (dev/preview-safe fallback), including a current domain locale.
- **`sitemap.xml`** — see "Per-domain sitemaps" below.

### Per-domain sitemaps

`buildSitemaps(...)` (`server/publish/sitemap.ts`) returns `Sitemap[]` (`{ path, xml }`) instead of a single document:

- **`/sitemap.xml`** (root) lists ONLY main-host URLs — the default locale plus every prefix locale. Domain-locale URLs are excluded.
- **One `<basePath>/sitemap.xml` per published domain locale** (`localeOriginFor(locale, siteUrl) !== null`), listing only that domain's own absolute URLs (e.g. `example.fr/sitemap.xml` lists only `https://example.fr/...` URLs).
- Every sitemap — root or per-domain — still carries the FULL reciprocal `<xhtml:link rel="alternate" hreflang>` set across every published locale, computed once per item via the same `buildPageAlternates`/`buildRowAlternates` composers hreflang uses, so `<loc>` and its own alternates can never disagree, and a crawler landing on any one sitemap can discover every locale's URL.
- A site with no domain locales (prefix-only or single-locale) gets exactly one sitemap, byte-identical to pre-domain-routing output.
- Served host-aware by `tryServeSitemap` (`server/router.ts`): resolves the request host against `resolveRequestLocale('/sitemap.xml', locales, url.hostname)` and reads `<basePath>/sitemap.xml` for a domain host, `/sitemap.xml` otherwise — read from the same warm snapshot-memo `peek` as the router, so serving a sitemap is DB-free once the memo is warm.
- Same caveat as before Phase 4: an incremental single-row publish does not refresh any sitemap (root or per-domain) — only the next full publish does.

### Form-CSRF origins for locale domains

A public form published on a locale's own domain (`example.fr`) POSTs same-origin from that host, so its `Origin: https://example.fr` header is neither the platform origin nor any custom domain in the static `PUBLIC_ORIGIN` allowlist. `publicFormOriginAllowed` (`server/forms/handler.ts`) — the gate for `/_instatic/form/challenge` and `/_instatic/form/submit` **only** — additionally accepts an `Origin` whose host is a configured, **published** locale domain:

1. Missing `Origin` → reject (public form posts always come from a browser).
2. A foreign `sec-fetch-site` value → reject.
3. `originAllowed(req)` (the existing env-configured allowlist: platform + custom domain) → accept, unchanged.
4. **New:** `originMatchesPublishedLocaleDomain(origin)` → accept iff the origin's host matches `matchDomainLocale` (the SAME router matcher, reused so the CSRF gate accepts exactly the hosts the public router serves as that locale — never a superset) against a DB-free `peek` of the warm snapshot memo. When `siteUrl` is set and parseable, the origin's scheme must equal the canonical site's scheme; when `siteUrl` is unset, either `http:` or `https:` is accepted (a domain locale without a `siteUrl` can't compose absolute canonical URLs anyway, so scheme-matching against nothing would only reject a legitimately-served host).

This widens **only** the public-form gate. `originAllowed` — the admin/AI CSRF check in `server/auth/security.ts` — is untouched: locale domains never host the admin app, so an `Origin: https://example.fr` on an admin/AI request is still rejected. A cold snapshot memo (the boot-warm window) falls back to the env allowlist only — a transient 403 for a locale-domain form post in that narrow window, closed the instant the boot warm (or first request) lands.

### Operator guidance

- **DNS.** Point each locale's `domain` (an A/AAAA/CNAME record) at this installation before — or shortly after — configuring it in Settings → Languages. Until DNS resolves, requests to that host never reach this server, so the locale is unreachable at its domain (it remains reachable at its prefix path in the meantime).
- **`siteUrl` is required for the domain-routing pieces that need an absolute URL:** the canonical 301 from the main-host prefix path, hreflang/locale-nav absolute hrefs, and sitemap `<loc>`/scheme composition. A domain locale configured without a `siteUrl` still resolves and serves by host (routing itself doesn't need `siteUrl`), but none of the absolute-URL machinery activates.
- **`PUBLIC_ORIGIN` is NOT needed for locale-domain form posts** — the public-form CSRF gate accepts published locale domains dynamically from site settings (see above), with no env configuration required. `PUBLIC_ORIGIN` still governs the separate admin/AI CSRF check (`server/auth/security.ts`, `originAllowed`) and is unaffected by anything in this section — see [docs/deployment/README.md](../deployment/README.md).
- **Dev / no host match.** Any request whose host doesn't match a configured locale `domain` (localhost, a Vite dev server, an unrecognized proxy hostname) falls straight through to path-prefix resolution — `localhost:5173/fr/...` keeps serving the `fr` locale even when `fr` is also configured with a production `domain`. There is no separate "dev mode" switch; it's simply the fallback branch of the same host-match check.

---

## Publish layout

A full publish (`publishDraftSite`, `server/publish/publishSite.ts`) bakes Layer A artefacts **once per published locale** — `resolveSiteLocales(publishedSite.settings).filter(l => l.published)`:

```text
uploads/published/current/
├── index.html                 ← default locale, root (basePath: '')
├── about.html
├── 404.html
├── en/                        ← secondary locale, basePath '/en'
│   ├── index.html
│   ├── about-us.html          ← localizedPageSlug('about', 'en', false) may differ from the primary slug
│   └── 404.html
├── posts/hello-world.html     ← default-locale data row
├── en/posts/hello-world.html  ← secondary-locale data row (or its translated slug)
├── sitemap.xml                ← baked once, only when settings.siteUrl is set
├── _instatic/css/...          ← locale-invariant, baked once
└── _instatic/assets/...       ← locale-invariant, baked once
```

- **404 bake** ignores the hide rule — every published locale gets a 404 page regardless of translation state, since it's the universal fallback, not routed content.
- **Page bake**: for each page × published locale, a secondary locale under `fallback: 'hide'` with `!hasLocaleTranslation(page.localizations, locale.code)` is skipped entirely — no artefact is written, because Layer A's disk read (`readArtefact`) has no hide-rule awareness of its own; an artefact that shouldn't exist must never be written. Otherwise the page renders through `renderPublishedSnapshot(..., { locale })` and bakes to `locale.basePath + (slug === 'index' ? '/' : '/' + slug)`.
- **Row bake** (`server/publish/bakeDataRows.ts`) mirrors the page loop, one artefact per (row, published locale), skipped under the same hide rule, bake path `locale.basePath + publicRowPath(tableRouteBase, effectiveSlug)`.
- **Runtime JS / CSS bundles** (`reset`, `framework`, `style`) are **locale-invariant** and baked once outside the locale loop — translated text can shift the page-scoped `userStyles` hash, so that one bundle is still recomputed per render.
- **Incremental single-row publish** (`server/publish/publishRow.ts`, `publishDataRow`) applies the same per-locale write + hide-rule skip, and derives each locale's *previous* effective slug from the frozen `data_row_versions.localizations_json` of the prior publish to remove any stale localized artefact (a primary rename inherited by an override-less locale, a changed override, or a deleted override falling back to the primary slug). `removeDataRowArtefact` (unpublish / soft-delete / status retraction) loops every published locale the same way.

Single-locale sites are provably unaffected: `resolveSiteLocales` with no `localization` config always yields exactly one `basePath: ''` locale, so every one of the loops above runs once, identically to the pre-localization single bake.

---

## SEO — hreflang and sitemap

### `<html lang>` and per-locale SEO

`publishPage`'s `options.localeMeta` (`{ lang, isDefault, seo?, alternates }`) is `undefined` only for a **single-language site** (one published locale, or no `siteUrl`) — this is what keeps that output byte-identical to pre-localization HTML. For a secondary locale, `buildLocaleMeta` (`server/publish/publicRenderer.ts`) supplies `lang: locale.code`, `isDefault: false`, `seo` from `localizedSeo(...)` (falling back to the page's own `metaTitle`/`metaDescription` when the override omits a field), and the hreflang alternate list. For the **default locale** on a site that publishes 2+ locales with a `siteUrl`, `buildLocaleMeta` still returns a `localeMeta` — `isDefault: true`, `lang` = the default code (identical to the pre-localization `<html lang>`), `seo` left undefined, and the full self-referencing alternate set — so hreflang is reciprocal (see below). `isDefault: true` suppresses only the per-locale content threading (`<instatic-hole data-instatic-locale>`), keeping the default page's markup byte-identical apart from the added alternate `<link>`s.

### hreflang alternates — `src/core/publisher/hreflang.ts`

```ts
buildPageAlternates({ siteUrl, locales, page }): LocaleAlternate[]
buildRowAlternates({ siteUrl, locales, routeBase, slug, localizations }): LocaleAlternate[]
```

Both are pure functions (no I/O). Rules, shared by both:

- One entry per **published** locale, `hreflang: locale.code`, `href` composed from `siteUrl + locale.basePath + <path>` (page: `pageAlternateHref`; row: `rowAlternateHref`, which joins the table's route base — `buildPageAlternates` has no concept of a table route base, so this is a parallel function, not a wrapper). **Exception:** a domain locale (`localeOriginFor(locale, siteUrl)` returns an origin — see "Domain routing" → "Domain-aware hrefs") composes `href` as `origin + '/' + <path>` instead — no `basePath`, since the domain serves at its own root.
- A `fallback: 'hide'` secondary locale only contributes an entry when `hasLocaleTranslation(...)` is true for that item.
- A trailing `hreflang="x-default"` entry always points at the default locale's URL.
- Returns `[]` when at most one locale is published — hreflang is noise on a single-language site.

**hreflang is reciprocal and self-referencing** (spec §5). On a site that publishes 2+ locales with a `siteUrl`, the default-locale page emits the *same* alternate set as every secondary locale — it links to `/de/…`, `/en/…`, and an `x-default`, including a self-referencing entry for its own URL. This is what search engines that require reciprocal hreflang pairs need to trust the cluster. The default locale carries these `<link>`s via a `localeMeta` with `isDefault: true` (which keeps its content rendering byte-identical — no `data-instatic-locale` threading). Only a genuine **single-language site** (one published locale, or no `siteUrl`) emits no alternates at all, staying byte-identical to pre-localization output.

Row-rendered pages (`renderPublishedDataRowTemplate`) get the same `<link rel="alternate">` treatment via `buildRowAlternates` — a published data row at `/en/posts/hello-world` emits hreflang alternates exactly like a page route does.

### Visitor-facing language navigation — `base.locale-switcher`

The `base.locale-switcher` module (`src/modules/base/locale-switcher/`) is the on-page language switcher a visitor clicks to read the current page in another language. It is the visitor-facing counterpart of the editor's canvas locale switcher — different surface, different concern.

- **Caller-resolved data, pure render.** The module reads NOTHING from site settings itself. `buildLocaleNav` (`src/core/publisher/localeNav.ts`) is a pure builder the **server renderer** calls once per render pass — from `renderMergedTemplate` in `server/publish/publicRenderer.ts` — producing `{ current, items: [{ code, label, href, isCurrent }] }`. The result threads through `PublishPageOptions.localeNav` → `RenderConfig.localeNav`, and `renderNode.ts` injects it as `props._resolvedLocaleNav` (the same injection pattern as `_resolvedMediaByKey` / `_resolvedAutoSizes`) for the module's pure `render()` to turn into markup.
- **Composed from the PRIMARY page/row, never the walked tree.** On a secondary-locale render the page handed to `publishPage` is the **overlaid** document — `localizePage` has already rewritten its `slug` — and on a template render it is the merged template tree. Building URLs from either points the default-locale link at the translated slug (a 404). `buildLocaleNav` therefore takes an explicit target: `{ kind: 'page', page: primaryPage }`, `{ kind: 'row', routeBase, slug, localizations }` (rows mirror `rowAlternateHref` minus the origin), or `{ kind: 'roots' }` (every locale links its root — used for the 404 template).
- **Relative hrefs, not absolute — except across a domain-locale host.** Unlike hreflang metadata (a cross-host SEO signal that needs a full `siteUrl` origin), the switcher is same-host visitor navigation, so each href defaults to `locale.basePath + <path>` — correct with or without a configured `siteUrl`. `index` collapses to the locale root; per-locale slugs come from `localizedPageSlug` / `localizedRowSlug`. Content hidden in a secondary locale (`fallback: 'hide'` + no `hasLocaleTranslation`) links that **locale's root** rather than a per-item URL the router would 404 on, mirroring the hide-rule in `buildPageAlternates`. A relative href breaks the moment either side of the link is a domain locale (its own host is different from the page currently being rendered), so `buildLocaleNav` accepts an optional `siteUrl` and switches to absolute hrefs in that case — full cross-host matrix in "Domain routing" → "Domain-aware hrefs".
- **Clean HTML, zero JS.** `render()` emits `<nav aria-label="Languages">` with one `<a href hreflang lang>` per locale. The current locale renders as a non-link `<span aria-current="true" lang>` (you are already on it). No `<select>` variant exists — a select needs inline JS to navigate on change, which violates the clean-HTML / no-runtime / CSP contract, so links are the only correct no-JS form. There are no authored props.
- **Empty when there's nothing to switch.** `buildLocaleNav` returns `undefined` (and `render()` emits an empty string) when fewer than two locales are published; the module also renders nothing on surfaces that don't thread `localeNav` (e.g. the agent read surface). The editor's preview overlay, the Content-workspace entry preview, and the Layer C hole-fragment endpoint (`server/handlers/cms/hole.ts`, from the untranslated `foundPage`; template-page holes use the `roots` target since they carry no entry context) all DO thread it; the canvas editor component resolves the same data from the editor store, showing a placeholder strip in the single-locale case so the node stays selectable.
- Covered by `src/__tests__/publisher/localeSwitcherRender.test.ts` (builder + injection + markup) plus the wiring regressions in `src/__tests__/server/publicRendering.test.ts` (secondary render links the default locale at the primary slug) and `src/__tests__/server/holeRouteHandler.test.ts` (same guarantee inside a fetched hole fragment).

### `sitemap.xml` — `server/publish/sitemap.ts`

```ts
buildSitemaps({ siteUrl, locales, pages, rows }): Sitemap[]   // Sitemap = { path, xml }
```

Pure, no I/O. One `<url>` per (page or row) × published locale, applying the same `fallback: 'hide'` rule as the bake loops. `pages` must already be pre-filtered to non-template pages by the caller (`isTemplatePage`). Each `<url>` carries the full `<xhtml:link rel="alternate" hreflang="...">` set from `buildPageAlternates`/`buildRowAlternates`; `<loc>` is composed by the exact same `pageAlternateHref`/`rowAlternateHref` functions the alternates use, so `<loc>` and its own alternates can never disagree. On a site with one or more **domain** locales the result partitions into a root `/sitemap.xml` (main-host URLs only) plus one `<basePath>/sitemap.xml` per domain locale — see "Domain routing" → "Per-domain sitemaps" for the full partitioning rule. A prefix-only/single-locale site gets exactly one entry, byte-identical to pre-domain-routing output.

`publishSite.ts` bakes every entry `buildSitemaps` returns **only when `settings.siteUrl` is set** — the sitemap opts in, it isn't unconditional. Each is written inside the same per-artefact try/catch as everything else, so one bad sitemap build never aborts the whole publish; the new slot is simply left without that `sitemap.xml` until the next successful full publish. **An incremental single-row publish does not refresh any sitemap** — root or per-domain — it only refreshes on the next full publish (documented in `publishSite.ts` and `server/router.ts`).

Served by `GET /sitemap.xml` (`tryServeSitemap` in `server/router.ts`), host-aware: it resolves the request host against the published locales and reads `<basePath>/sitemap.xml` for a domain host, `/sitemap.xml` otherwise, off the `current` slot symlink like every other Layer A artefact — `content-type: application/xml; charset=utf-8`, 404 when nothing has baked one.

---

## Layer C — locale-aware hole fragments

`<instatic-hole>` placeholders (`src/core/publisher/renderNode.ts`) carry `data-instatic-locale="<code>"` whenever the page render's `RenderConfig.localeCode` is set — which happens only for a non-default-locale render (`publishPage` sets `config.localeCode = options.localeMeta?.lang`). For the default locale the attribute is omitted entirely, keeping the emitted markup byte-identical to pre-localization output.

The Layer C runtime (`server/publish/holeRuntime.ts`) reads `el.dataset.instaticLocale` and appends `&locale=<code>` to the fragment fetch URL:

```text
GET /_instatic/hole/<nodeId>?v=<publishVersion>&u=<page-url>&locale=<code>
```

`handleHoleRequest` (`server/handlers/cms/hole.ts`) resolves `?locale=` against `resolveSiteLocales(snap.site.settings)`: an unknown, unpublished, or missing code falls back to the default locale rather than a 400 — mirroring `resolveRequestLocale`'s own graceful-degradation style (the existing `?v=` staleness check already covers "content moved on"). The resolved locale is applied via `localizePage` before rendering the node subtree, and threaded into `renderHoleFragment`'s `RenderConfig.localeCode` so any nested hole inside the fragment carries the same locale.

The shared-hole Layer B cache key includes `locale=<code>` **only for a non-default locale** — the default-locale (or single-language-site) cache key format is untouched, so the zero-diff invariant holds at the cache-key level too.

---

## Translation status core

Registry-free, predicate-injected — `@core/page-tree` never imports `@core/module-engine`. Source of truth: `src/core/page-tree/translationStatus.ts`.

### What is translatable

| Predicate | Surface | Rule |
|---|---|---|
| `isTranslatableProp(definition, propKey)` (`src/core/module-engine/translatableProp.ts`) | Site-editor node props | `true` iff `propKey === definition.inlineTextEdit?.prop` OR the Properties control type is text-like (`text` / `textarea` / `richtext`). Excludes `select` / `toggle` / `number` / `color` / `url` / `image` / `media` / `svg` / `dataTable` / `group`. Tolerates `undefined` (a node of an uninstalled module contributes nothing). |
| `isTranslatableDataField(field)` (`src/core/data/fields.ts`) | Content-workspace CMS cells | The DATA-field twin: `text` / `longText` / `richText` translate; every other field type does not. |

### Source hash and status

- `translatableSourceHash(page, isTranslatable)` and `translatableRowSourceHash(cells, slug, isTranslatableField)` fingerprint the **primary** content at translation time. Both build a canonical, key-sorted JSON of only the string-valued translatable surface (node props / cells) plus slug + title, then FNV-1a-hash it via one shared private `fnv1aHex` (never duplicated) — 16 lowercase hex chars, identical in browser and Bun (no `node:crypto`). Structural edits (reorder, move, wrap, class/style changes, non-translatable prop changes) never change the hash.
- The hash is stamped into `override.sourceHash` the first time any write **creates** a locale entry — from tree-prop writes (`stampLocaleSourceHash` in `localeGate.ts`), slug/SEO writes (`updateLocaleSlug` / `updateLocaleSeo`), and Content-workspace cell writes — always from the primary surface with the **persisted** slug (`slugFromTitle(...)`, not the raw editor box). Stamping is idempotent (guards `sourceHash === undefined`), so a later slug-only edit never overwrites a tree-write hash.
- `translationStatusFor(page, localeCode, isTranslatable)` → `missing` (no entry at all — `!hasLocaleTranslation`), `current` (`override.sourceHash === translatableSourceHash(...)`), else `outdated` (entry present but hash absent or stale → the primary copy changed since translation).

---

## AI-assisted translation

One structured model call translates a page's or content row's translatable surface into a secondary locale and returns a mergeable override patch. The same engine backs three surfaces: the per-target endpoint, a background bulk runner, and the editor/Content-workspace "Translate" actions.

### The one-shot call — `runStructured`

`runStructured(db, { scope, tool, system?, user, signal?, actorUserId })` (`server/ai/structured/runStructured.ts`) is the primitive underneath translation (and any future content-scale AI feature that needs one schema-shaped answer, not a streaming agent turn). It is not part of the streaming chat runtime documented in [docs/features/agent.md](agent.md) — it shares only the driver adapters and SSE plumbing (`runSingleToolCall`, `server/ai/drivers/http/singleCall.ts`), not `runToolLoop`.

Flow: resolve the scope's `ai_defaults` row → decrypt the credential → `driver.buildAdapter(...)` → drive the provider with the caller's TypeBox schema as the ONLY tool, forced via the provider's native `tool_choice` (`AiStreamRequest.forcedToolName`) → validate the tool call's arguments against the schema → **one corrective retry** on a validation miss (a plain user turn naming the errors) → cost via native cost (when the provider reports it, e.g. OpenRouter) or `resolveCostUsd` → `ai.translate.started` / `.completed` / `.failed` audit events (see [docs/features/audit-log.md](audit-log.md)).

Typed errors, both mapped to HTTP by callers: `AiNotConfiguredError` (no `ai_defaults` row for the scope, or its credential vanished — status 400, message names the `/admin/ai/defaults` fix) and `AiStructuredCallError` (status 502, `reason: 'provider' | 'invalidOutput'` — the provider errored / returned no tool call, or the retry also failed validation).

### The translation engine — `server/ai/translate/`

`translatePage(db, { page, siteSettings, targetLocale, mode, signal?, actorUserId })` and `translateRow(db, { cells, slug, localizations, fields, siteSettings, targetLocale, mode, signal?, actorUserId })` (`engine.ts`) both:

1. Collect the translatable surface via the shared collectors — `collectTranslatableSurface(page, predicate)` → `{ slug, title, nodes: { nodeId: { prop: string } } }`, `collectTranslatableRowSurface(cells, slug, predicate)` → `{ slug, cells: { fieldId: string } }` (`src/core/page-tree/translationStatus.ts`, re-exported from the `@core/page-tree` barrel). These are the same collectors `canonicalTranslatable*Json` (the status-hash functions) build on — one enumeration, never duplicated.
2. Build a request inventory (`inventory.ts`), filtered by **mode**: `'all'` sends every translatable string; `'missing'` sends only strings without an existing override for the target locale (skipped strings are counted in `skippedExisting`, never re-sent). Each item gets an opaque id — `node:<nodeId>:<prop>`, `cell:<fieldId>`, `slug` — and a `targets: Map<id, WriteTarget>` records where its translation writes back; mapping is always an explicit lookup, never string parsing. The built-in `seoTitle` / `seoDescription` row cells keep their `cell:<fieldId>` id but their `WriteTarget` is `{ kind: 'seo', key }`, so the translation lands in `localizations[locale].seo.title` / `.description` where the Content UI and publisher read it — routing is a write-target concern only, the surface hash is unchanged.
3. An **empty inventory short-circuits before any model call** (asserted in tests by checking `fetch` is never hit) — nothing to translate, no cost.
4. Otherwise one `runStructured` call (scope `'site'` for pages, `'content'` for rows) forces a single `submit_translations` tool whose schema is a flat `{ items: [{ id, text }] }` (no dynamic keys — Anthropic-safe).
5. The response maps back into a `LocaleContentOverride` **patch carrying only the keys it just translated**, plus `sourceHash` stamped from the row's/page's PRIMARY surface at translation time (`buildPatch` in `inventory.ts`). Unknown or duplicate response ids are dropped and counted; ids the model omitted are simply left untranslated; a translated slug that normalizes to empty is ignored. Nothing translated ⇒ `patch: null` (no `sourceHash`).

The patch is a **partial overlay to be merged**, never a replacement — `mergeLocaleOverridePatch(existing, patch)` (`src/core/page-tree/localizations.ts`, exported from the barrel) is the single merge rule every writer uses: `cells`/`seo` shallow-merge per key, `tree` merges per nodeId **and per prop within a node** (so a `'missing'`-mode partial translation cannot drop an already-translated sibling prop), `slug`/`sourceHash` are replaced when the patch carries them, and any key the patch omits survives from `existing`. The server's `apply: 'server'` write path, the bulk runner, the Site editor's `applyLocaleOverridePatch` store action, and the Content workspace's `applyTranslationPatchToDraft` all call this one function — server and every editor surface can never disagree on what a patch does.

**SEO** for **rows** is translated automatically: the `seoTitle` / `seoDescription` built-in post-type cells are ordinary translatable text fields, so they are always in the surface and inventory, and their write target is routed to `localizations[locale].seo.title` / `.description` (the slot the Content UI and publisher read — writing them into `.cells` would be invisible and waste tokens). **Pages** have no equivalent canonical primary-SEO source in the current data model, so page SEO is not translated. `title` is excluded from the inventory (part of the hash surface, no per-locale override slot).

### `POST /admin/api/cms/translate` — per-target endpoint

`server/handlers/cms/translate.ts`. Body: `{ target: { kind: 'page' | 'row', id }, locale, mode: 'missing' | 'all', apply: 'return' | 'server' }`. Response: `{ applied, patch, stats: { translated, skippedExisting, dropped }, costUsd }`.

- **`apply: 'return'`** — the patch comes back in the response; nothing is written server-side. The caller (the editor) applies it through a store/draft action so the live workspace stays authoritative and the change is undoable.
- **`apply: 'server'`** — the patch is merged and persisted immediately via `applyTranslationPatch` (`server/ai/translate/serverApply.ts`). The row is **re-read INSIDE the transaction** (never the caller's pre-call snapshot, which can be seconds/tens-of-seconds stale): the fresh `localizations[locale]` is merged with `mergeLocaleOverridePatch` and written through the SAME seq-stamped path the site-document save uses (`allocateSiteSeq` + `applyDataRowChangesInTx`, re-writing the **fresh** `cells`/`slug` unchanged — draft-only, publish state untouched). This preserves any concurrent primary or sibling-locale edit that landed during the model call instead of reverting it; if the fresh primary changed, the patch's pre-call `sourceHash` is now stale so status reads `'outdated'` (intended). A content row additionally fires `content.entry.updated` (empty changed-field list) so the Content workspace and plugins reconcile.
- **Gating** — both required: the `ai.tools.write` capability (the AI-mutation floor, same as chat's write tools) AND a per-kind content-write cap — `page` needs `site.content.edit` / `site.structure.edit` (`PAGE_WRITE_CAPS`); `row` needs `content.edit.own` / `content.edit.any` / `content.manage` (`ROW_WRITE_CAPS`). A `kind: 'row'` target whose table is a structural system table (`pages`/`components`/`layouts` — system, non-`postType`) is rejected with 400, closing a kind-swap path where a row-only caller could otherwise reach a page.
- **Locale validation** — `locale` must be a currently-configured **secondary** locale (`resolveSiteLocales`); the default locale and unconfigured codes are rejected with 400.
- **Open-workspace guard** — `apply: 'server'` is rejected with **409 `code: 'workspace_open'`** when the ACTING user's matching editor bridge is open (`hasEditorBridge(user.id, scope)`, page → `'site'` scope, row → `'content'` scope; see [docs/features/mcp-connectors.md](mcp-connectors.md) for the bridge). This protects the acting user's own unsaved work; **other users' open workspaces remain a known hazard** until live-sync reconciliation lands — the same hazard every headless write (including bulk runs) shares.
- **Errors** map to `{ error, code }`: `AiNotConfiguredError` → 400 `code: 'ai_not_configured'`; `AiStructuredCallError` → 502 `code: 'ai_provider'` / `'ai_invalidOutput'`. `runStructured` already emits the `ai.translate.*` audit events — the handler does not double-audit.

### Bulk translation runs

A "translate the whole site into locale X" background job. Storage: `translation_runs` (migration `022_translation_runs`, additive on both dialects — id, locale, mode, `status` CHECK in `running`/`completed`/`failed`/`cancelled`, `total`/`done`/`failed` counters, `error`, `created_by_user_id`, timestamps; a **partial unique index** `(locale) where status = 'running'` enforces one active run per locale at the DB layer). Repository: `server/repositories/translationRuns.ts`.

**Scheduler** — `server/ai/translate/bulkRunner.ts`, started next to the publish scheduler in `server/plugins/runtime.ts`. Leader-locked via `withSchedulerLeaderLock` (`server/db/advisoryLock.ts`) with its own advisory key `448190273` (distinct from publish's `982410937` and plugins' `712830541`), ticking every 5s, translating up to 4 items per tick (each item is a full provider round-trip — the cap bounds one tick to a handful of sequential model calls).

**Enumeration is status-derived — no persisted item list.** Every tick re-derives the pending set from live content: a non-template page or translatable-table row is pending iff its `translationStatusFor`/`translationStatusForRow` is not `'current'` AND its mode-filtered inventory has ≥1 string. A successful translate stamps `sourceHash`, flipping the item to `'current'` — the row's own localization state IS the cursor, restart/leader-handoff safe with zero extra persisted state. `total` is counted once at run creation (`countPendingTranslationItems`); `done` is derived every tick (self-correcting, monotonic).

**Termination policy**: empty pending set ⇒ `completed`; `AiNotConfiguredError` on any item ⇒ fast-fail the whole run immediately (no point grinding a misconfigured provider); any other per-item error (a throw or a patch-less result) ⇒ record the first error and add the item to a **per-run in-memory skip set**. Each tick's batch draws only from **non-skipped** pending items, so a deterministically-failing head item can never starve the items behind it — every pending item is attempted exactly once per run. The run **fails only once every remaining pending item is in the skip set** (all attempted, none translatable) and an error was recorded, `failed` = the freshly re-enumerated remainder. This is the poison-batch fix: the previous stall check failed the whole run the instant the first batch (the stable enumeration head) all failed, so items 5+ were never attempted, deterministically on every restart. A completed run always clears a stale recorded error. The skip set is memory-only, pruned when a run stops running (so leader handoff / restart re-attempts every still-pending item once). Cancellation is honored between items (each re-reads the authoritative run status).

**Endpoints** — `server/handlers/cms/translateRuns.ts`:

| Endpoint | Gating | What it does |
|---|---|---|
| `POST /admin/api/cms/translate/runs` `{ locale, mode }` | `ai.tools.write` AND `PAGE_WRITE_CAPS` AND `ROW_WRITE_CAPS` (a run touches both surfaces) | Creates a `translation_runs` row (409 `code: 'run_in_progress'` if one is already `running` for the locale — checked both by a pre-check query and by the partial unique index catching a start-race, so it is never a 500). Zero pending items settles the run `completed` immediately. |
| `GET /admin/api/cms/translate/runs?locale=` | `ai.tools.write` | Returns `{ latest, recent }` — the newest run and up to 10 recent runs for the locale. Callers poll this while `latest.status === 'running'`. |
| `POST /admin/api/cms/translate/runs/:id/cancel` | Same as create | Sets the run's status so the next tick honors cancellation between items. |

Bulk writes are headless by design — there is no acting session to guard, so the interactive endpoint's per-acting-user workspace guard doesn't apply here; other users' open workspaces are the same documented hazard.

### Editor and Content-workspace UI actions

| Surface | Entry point | Mode selection |
|---|---|---|
| Site editor canvas | `LocaleSwitcher` (`src/admin/pages/site/canvas/LocaleSwitcher.tsx`) — a "Translate to `<label>`" / "Re-translate to `<label>`" item below the locale rows, shown only for the currently **active** secondary locale | `translatePageActionFor(status)`: `missing` status → `mode: 'missing'`; `outdated`/`current` → `mode: 'all'` (full re-translate — there is no per-string "changed since translation" signal yet) |
| Site editor dialog | `LocalizePageDialog` (`src/admin/shared/dialogs/LocalizePageDialog/`) — an optional secondary "Translate to `<label>`" button at the footer start, alongside the slug/SEO fields | Same `translatePageActionFor` mapping, shared with `LocaleSwitcher` via `useTranslatePageAction()` (`src/admin/pages/site/hooks/useTranslatePageAction.ts`) |
| Content workspace | `ContentSettingsPanel`'s "Translate entry" / "Re-translate entry" button, shown when a secondary locale is selected and the entry is editable | `translateEntryActionFor(status)` — the same status→label/mode mapping, deliberately duplicated (not imported) in `useTranslateEntryAction.ts` to avoid an import edge from the Content route into the Site editor's Zustand store module |
| Settings → Languages | `BulkTranslateControl` under each non-default `LocaleRow` — a mode `Select` ("Missing only" / "Re-translate all") plus a `Button` that toggles "Translate all content" / "Cancel" | Backed by `useBulkTranslateRun` (`src/admin/modals/Settings/sections/useBulkTranslateRun.ts`), polling `GET .../translate/runs` every 2s while a run is `running` |

Both `useTranslatePageAction` and `useTranslateEntryAction` call the endpoint with `apply: 'return'` and apply the patch themselves — `useTranslatePageAction` through the Site editor store's `applyLocaleOverridePatch(pageId, locale, patch)` action (one undo step), `useTranslateEntryAction` through the Content workspace's `applyTranslationPatchToDraft(localizations, locale, patch)` (`src/admin/pages/content/hooks/rowLocaleDraft.ts`), which folds into the row's open `localizations` overlay so the ordinary dirty-tracking and save path pick it up unchanged. Both hooks run one request at a time, abort in-flight requests on unmount, and surface an `ai_not_configured` failure as a persistent error toast naming the `/admin/ai/defaults` fix (no in-app link — see the hooks' module docs for why: a Router-dependent link would force `<Router>` context onto every canvas/chrome test).

Two collision guards protect against a translation landing mid-edit:

- **Site canvas** — `applyLocaleOverridePatch` cancels (not commits) any open inline-edit session on a node/prop the incoming patch also touches, so a stale coalesced edit can never overwrite the fresh translation; non-colliding sessions on other nodes survive untouched.
- **Content workspace** — `useTranslateEntryAction.translate` refuses up front (info toast, no request) when the draft has unsaved **primary** edits (`isPrimaryDirty`), since the endpoint reads the row's last-saved primary cells — unsaved secondary (localization) edits do NOT block it, since the merge overlays on top of them safely. While a request is in flight, `ContentSettingsPanel`/`ContentDocumentCanvas` lock the title, custom fields, and both Tiptap body editors (`translateBusy` feeds the same `editorEnabled` gate `canEditEntry` uses) so a keystroke can't race the patch; `applyTranslationPatch(locale, patch)` is locale- and entry-explicit so a mid-flight locale switch or entry switch can never misroute the patch, and `ContentPage` aborts the request on entry switch.

### Known limitations of AI-assisted translation

- **No per-string diff.** Re-translating an `outdated` or `current` page/row always uses `mode: 'all'` — the data model has no per-string "changed since last translation" signal, so a true partial re-translate isn't possible yet.
- **Page SEO is not translated.** Row SEO (`seoTitle` / `seoDescription`) is translated automatically into `localizations[locale].seo`, but pages have no single canonical primary-SEO source in the current data model, so page SEO is skipped.
- **Alt text and other media metadata are not translated.** The translatable surface is text-like node props and data-field cells only (see "Translation status core" → "What is translatable").
- **Other users' open editor workspaces remain a headless-write hazard.** The interactive endpoint guards only the ACTING user's own workspace; a bulk run or another user's server-apply can still be overwritten by someone else's next save until live-sync reconciliation lands.
- **One attempt per item per run.** The bulk runner attempts each pending item exactly once per run (a failure adds it to the run's in-memory skip set), so a transient failure is NOT retried within the same run — it is counted in `failed` at run end, and a later run (the item's status is still not `'current'`) picks it up. The skip set is memory-only, so a leader handoff / restart grants one fresh attempt.

## Editor translation model — Site editor canvas

The Site editor's secondary-locale editing mode lives in the store's helpers seam (`src/admin/pages/site/store/slices/site/localeGate.ts`); the 11 tree-mutation actions stay locale-naive. Full store/canvas mechanics: [docs/editor.md](../editor.md) → "Secondary-locale editing". The user-facing behaviour:

- **`activeLocale`** (`canvasSlice`, `null` = primary) is set by the `LocaleSwitcher` canvas-chrome pill (`src/admin/pages/site/canvas/LocaleSwitcher.tsx`), hidden unless `resolveSiteLocales(...).length >= 2`. Unpublished locales are listed (flagged "Not published") so you can author before publishing. Selecting a Visual Component document resets `activeLocale` to `null`.
- **Overlay rendering.** `selectActiveCanvasPage` applies `localizePage(page, locale, false)` in secondary mode (single-slot memo keyed on primary-page identity + locale), so the canvas shows the translated copy. Nodes with a translatable surface but no override yet get `data-locale-untranslated="true"` and an achromatic opacity tint (`EditorChromeInjector`).
- **Write redirection + gating.** Translatable prop writes land in `page.localizations[locale].tree[nodeId][prop]` (primary `node.props` untouched); structural edits and node↔class assignment are blocked with a warning toast. Inline text editing seeds and commits against `effectiveNodePropValue` (override if present, else primary), so a translated node is edited from its translation.
- **Per-locale slug + SEO.** `LocalizePageDialog` (`src/admin/shared/dialogs/LocalizePageDialog/`, opened from the Site Explorer page context menu when a secondary locale is active) edits the localized slug (empty = inherit, primary shown as placeholder) and SEO title/description; the primary title is shown disabled. Duplicate localized slugs are caught inline by `localizedPageSlugDuplicateError` (`src/core/page-tree/slugs.ts`) against every other page's **effective** slug in the locale.
- **Per-node reset.** A "Reset translation override" item in the node context menu (`LayerNodeContextMenu.tsx`) calls `resetNodeLocaleOverride(nodeId)` — visible only when the active secondary locale has a real override on a single selected node.
- **Status badges.** In secondary mode each Site Explorer **page** row shows a chip: `missing` → neutral "Untranslated", `outdated` → warning-toned "Outdated", `current` → nothing. Templates are skipped. The status text is threaded into the row's accessible name (`"Open page X — not translated into Deutsch"`), and the chip is `aria-hidden` presentational. Selectors: `selectPageTranslationStatus` / `selectActiveSecondaryLocaleLabel` (`store.ts`).
- **History + persistence.** Overrides live on the page inside `site`, so undo/redo and dirty tracking ride the same patches as every other edit; the editor save path persists `page.localizations` through `PUT /admin/api/cms/site-document` (`server/handlers/cms/siteDocument.ts`, omit-means-untouched at the repository).

## Admin UI

### Settings → Languages

`src/admin/modals/Settings/sections/LanguagesSection.tsx` reads/writes `site.settings.localization` through `useSiteSettingsController` (the same uniform settings source General/Publishing use). Per locale row: label + code, a "Default" badge on the default locale, a `Switch` for `published`, a `Select` for `fallback` ("Show primary content" / "Hide untranslated pages"), an `Input` for `pathPrefix` and one for `domain`, and a remove button (hidden on the default row). The default row's Published switch, Path prefix input, and Domain input are all `disabled` — `resolveSiteLocales` forces the default locale's effective `published` to `true`, ignores its `pathPrefix`, and every domain-aware composer ignores a default-locale `domain` (see "Domain routing"), so those controls would otherwise be silently-ignored writes.

**Domain field validation** (`validateLocaleDomain`) runs inline on blur, mirroring the existing path-prefix validation: empty is valid (no domain configured); a value with a leading scheme (`https://…`) is rejected with a "enter the bare hostname" hint; a malformed hostname (port, path, spaces) gets a generic format hint; a domain equal to the main site's host (parsed from `siteUrl`) is rejected ("the default locale already lives there"); a domain already used by another locale row is rejected as a duplicate. A validation failure renders an inline `role="alert"` under the field and the value is never persisted — only a value that passes commits, lowercase-normalized. The helper text under a secondary locale's Domain field states the live behavior: served at that domain's root instead of the path prefix, the main site's prefix path 301s there once configured, and the domain's DNS must point at this installation.

The first "Add language" seeds `defaultLocale` from the previously-implicit default (`getDefaultLocaleCode`) as an explicit, editable row alongside the new locale — before that, `localization` may be `undefined` entirely (an implicit single default locale).

**There is currently no UI action to change which locale is the default** after that first seed — `defaultLocale` is set once and not re-editable through this panel. Changing it requires a direct settings-document edit.

### Settings → General

The `siteUrl` field (`src/admin/modals/Settings/sections/GeneralSection.tsx`) writes `settings.siteUrl`, with helper text noting it's required for hreflang tags and `sitemap.xml` entries.

### Content workspace — per-locale entry editing

`useContentEntryDraft` (`src/admin/pages/content/hooks/useContentEntryDraft.ts`) owns the Content workspace's **own** `activeLocale` (independent of the Site editor's canvas `activeLocale` — the two surfaces never share locale state). It resolves the site's locales from `settings.localization` via `loadCmsSiteSettings` (`src/core/persistence/cmsData.ts`, a lightweight `GET /site` that reads just the shell's settings — it does not load the full `SiteDocument` the Settings modal uses) → `resolveSiteLocales`. A `Select` in the settings panel appears only when 2+ locales exist.

When a **secondary** locale is active, the text-like field getters/setters redirect into the row's `localizations[locale]` overlay instead of the primary cells — the read model mirrors the Site editor's `effectiveNodePropValue` (override value shown, primary offered as the placeholder when inherited):

| Field | Override target | Empty behaviour |
|---|---|---|
| Title, Body, custom **text-like** cells (`text` / `longText` / `richText`) | `localizations[locale].cells[fieldId]` | Blank removes the key → inherits the primary cell |
| Row slug | `localizations[locale].slug` | Blank removes the key → inherits the primary slug. The raw input is normalised through `slugFromTitle` — the SAME normaliser the primary row-slug path uses — so "Hallo Welt" becomes `hallo-welt` rather than an unroutable literal |
| SEO title / description | `localizations[locale].seo.{title,description}` | Blank clears it (row SEO is read from `.seo` at publish, not from cells) |

Non-translatable fields (media, number, relation, select, …) and row-level identity (collection, status, author, featured media) render **disabled** with a hint while a secondary locale is active — primary state is never mutated. Row-level operations (rename / duplicate) snapshot from the hook's `primary*` values, never the effective ones, so a translation session can't leak a translation into primary cells. The translatable-cell judgment is `isTranslatableDataField` (`src/core/data/fields.ts`) — text-like data-field types, the DATA-field twin of `isTranslatableProp`'s control-type rule.

**Staleness stamping.** The first time a locale override gains content, the draft stamps `sourceHash = translatableRowSourceHash(primaryCells, primarySlug, isTranslatableField)` (`src/core/page-tree/translationStatus.ts`) — the row-level counterpart of `translatableSourceHash`, sharing the same canonicalization + FNV-1a internals (extracted into a private `fnv1aHex`, never duplicated). The predicate is injected (excludes the slug field, carried as the hash's own `slug` key). `rowLocaleDraft.ts` holds the pure overlay-manipulation helpers (write/prune/stamp).

**Save path.** `saveDraft` threads `localizations` to `PATCH /admin/api/cms/data/rows/:id` **only when it changed** (omit-means-untouched), so an ordinary primary-content save never rewrites the stored map. `RowUpsertBodySchema` (`server/handlers/cms/data/schemas.ts`) and `SaveDataRowDraftInputSchema` (`src/core/data/schemas.ts`) both carry the optional field; `handleRowItemPatch` forwards it to `saveDataRowDraft` (repository already round-tripped it since Phase 1). Covered by `server/handlers/cms/data/__tests__/rows.localizations.test.ts`.

**Per-entry translation status (list).** The Content Explorer's entry list shows a translation-status chip per row for the workspace's active secondary locale (`ContentExplorerPanel` receives `secondaryLocaleCode` / `secondaryLocaleLabel`, mirroring `useContentEntryDraft`'s locale selection). The status comes from `translationStatusForRow` (`src/core/page-tree/translationStatus.ts`) — the row-level twin of `translationStatusFor` — over each entry's own collection field set. Only `missing`/`outdated` render (a chip on every up-to-date entry is noise); the chip is `aria-hidden` and its sentence is folded into the row button's accessible name, mirroring the Site Explorer's `TranslationStatusChip` a11y pattern.

**AI translation.** `ContentSettingsPanel` renders a "Translate entry" / "Re-translate entry" button next to the locale hint whenever a secondary locale is selected on an editable entry — see "AI-assisted translation" → "Editor and Content-workspace UI actions" for the full flow, the primary-dirty guard, and the in-flight field-locking behavior.

---

## Forbidden patterns

| Pattern | Use instead |
|---|---|
| Re-implementing slug fallback (`localizations?.[code]?.slug ?? primary`) inline at a new call site | `localizedRowSlug` / `localizedPageSlug` — a non-trim-checked inline copy can disagree with the router on an empty-string override (this exact bug was found and fixed across four call sites during Phase 1). |
| Checking `localizations?.[code]?.slug !== undefined` (or similar) to decide "is this translated" for the hide rule | `hasLocaleTranslation` — the single definition of "translated," shared by routing and every bake path. |
| Adding/removing/reordering nodes in a `LocaleContentOverride.tree` entry | Overrides only patch `props` on existing node ids. Structure changes require editing the primary tree. |
| Writing `localizations_json` unconditionally (`input.localizations ?? null`) from a generic content-save path | Only write it when the caller explicitly passes `localizations`; omitting the field must leave stored translations untouched (see `updateDataRowDraftCells`). |
| `delete page.localizations` (or letting undo drop the key) when a page's last override is cleared | Keep an emptied bag as `{}` — the save layer reads `undefined` as "untouched" and `{}` as "clear", so deleting the key omits the column and the stored (stale) map resurrects on reload/publish. `pruneLocaleOverride` prunes to `{}`, and `retainClearedLocalizations` re-asserts `{}` across undo/redo. |
| Assuming the default locale's rendered page carries no hreflang `<link>` tags | On a site with 2+ published locales and a `siteUrl` it DOES — the alternates are reciprocal and self-referencing (see "SEO" above). Only a single-language site omits them. |

---

## Known limitations

These are correct-by-design gaps, not bugs — content still renders, but the localized output or editing surface is incomplete in these specific spots:

- **Loop-rendered collection content is not locale-threaded.** A loop (post list, related-items grid, etc.) rendered on a secondary-locale page currently emits each item's **primary-locale** cells and an **unprefixed** permalink — the loop prefetch (`server/publish/loopPrefetch.ts`) resolves rows against the default locale and `publishedDataRowToLoopItem` builds `/posts/<primary-slug>` rather than `/<basePath>/posts/<translated-slug>`. Only the page/row that owns the route is localized; its embedded collection listings are not. Threading the requesting locale into loop prefetch + permalink composition is a fast-follow.
- **No `<link rel="canonical">` is emitted yet.** For a `fallback: 'primary'` locale, the primary content is served at the localized URL verbatim, which is duplicate content across the primary and localized URLs. hreflang mitigates this, but an explicit per-page canonical is the stronger signal — see "Roadmap".
- **A hole fragment from a per-entry template page links locale roots.** Layer C hole fragments carry no entry context (no row id is forwarded to `/_instatic/hole/<nodeId>`), so a `base.locale-switcher` inside a dynamic subtree of a template-origin page uses the `roots` nav target — every locale links its root rather than the translated row URL. Non-template pages get full per-page hrefs.
- **The switcher `<nav aria-label="Languages">` label is hardcoded English.** Not derived per-locale. Cosmetic; the links themselves are correct.
- **Inherited rich-text/body shows blank in the Content workspace.** When a locale inherits a `richText`/body cell, the editor renders empty rather than overlaying the primary text as faint context (plain inputs do show the primary as a placeholder).
- **The default locale cannot be changed in the UI.** `defaultLocale` is seeded once (`getDefaultLocaleCode`) and not re-editable through the Languages panel — changing it requires a direct settings-document edit. Carried from Phase 1.
- **AI-assisted translation gaps.** See "AI-assisted translation" → "Known limitations of AI-assisted translation": no per-string diff (re-translate always covers the full surface), SEO/alt-text/media are not auto-translated, other users' open workspaces remain a headless-write hazard until live-sync, and the bulk runner has no per-item retry cap.
- **A renamed row's redirect record is keyed by primary slug only.** Locale-aware redirects (a translated slug that itself changes) were out of scope for domain routing, same as prefix routing before it — see "Serving a secondary locale's route".
- **A cold snapshot memo right after a restart is a narrow, self-healing window.** Until `warmLatestSnapshotMemo` completes at boot (before `Bun.serve` starts accepting connections) or a read fails transiently, a domain-locale form POST in that instant falls back to the env `PUBLIC_ORIGIN` allowlist only (a transient 403); the very next request warms the memo. See "Domain routing" → "Snapshot-memo warm lifecycle" and "Form-CSRF origins for locale domains".

## Roadmap (not built yet)

Locale settings and the row override schema were deliberately shaped to not require breaking changes for these. **Phase 4 (domain-per-locale routing) is DONE** — see "Domain routing" for the host-aware router, canonical redirects, domain-aware hreflang/locale-nav hrefs, per-domain sitemaps, and locale-domain form-CSRF acceptance. Remaining:

- **`<link rel="canonical">`.** Not emitted yet. Most relevant for `fallback: 'primary'` locales, where the primary content is served at the localized URL (duplicate content) — a per-page canonical would point search engines at the authoritative URL.
- **Fast-follows** (see "Known limitations"): loop locale-threading, hole-fragment per-entry context, per-locale switcher label, inherited rich-text preview, a default-locale-change UI, locale-aware redirect records, and the AI-assisted-translation gaps listed above.

---

## Related

- [docs/features/publisher.md](publisher.md) — the page-tree-to-HTML pipeline localization renders through; per-locale bake + artefact layout
- [docs/features/site-shell.md](site-shell.md) — `SiteSettings` shape (`localization`, `siteUrl` fields)
- [docs/features/content-storage.md](content-storage.md) — `data_rows` / `data_row_versions`, where `localizations_json` is stored
- [docs/server.md](../server.md) — the public router chain, `GET /sitemap.xml`, the translate + translate-runs endpoints, the bulk-translation scheduler
- [docs/features/agent.md](agent.md) — the streaming AI Agent runtime `runStructured` is a sibling primitive to, not part of
- [docs/features/audit-log.md](audit-log.md) — `ai.translate.started/completed/failed` event shapes
- [docs/reference/database-dialects.md](../reference/database-dialects.md) — migration `021_row_localizations` / `022_translation_runs` rules
- Source-of-truth files:
  - `src/core/page-tree/siteSettings.ts` — `LocaleConfig`, `LocalizationSettings`, `resolveSiteLocales`, `getDefaultLocaleCode`
  - `src/core/page-tree/localizations.ts` — `RowLocalizations`, `parseRowLocalizations`, `mergeLocaleOverridePatch`
  - `src/core/page-tree/localize.ts` — the resolution engine
  - `src/core/page-tree/translationStatus.ts` — `translatableSourceHash`, `translatableRowSourceHash`, `translationStatusFor`, `collectTranslatableSurface`, `collectTranslatableRowSurface`
  - `src/core/module-engine/translatableProp.ts`, `src/core/data/fields.ts` — `isTranslatableProp` / `isTranslatableDataField`
  - `src/admin/pages/site/store/slices/site/localeGate.ts`, `localeActions.ts` — Site-editor secondary-locale gate + override actions
  - `src/admin/pages/site/canvas/LocaleSwitcher.tsx`, `src/admin/shared/dialogs/LocalizePageDialog/` — canvas switcher + per-locale slug/SEO dialog
  - `server/publish/localeRouting.ts` — `resolveRequestLocale`, `matchDomainLocale`, `parseCanonicalSite`, `domainLocaleForPrefixRequest`
  - `server/publish/publicRouter.ts` — locale-aware route resolution, `renderPublicResolution`'s one-resolution-per-request + canonical 301
  - `server/publish/publishedSnapshotCache.ts` — `warmLatestSnapshotMemo`, `peekLatestSnapshotForVersion`, the boot/publish/retraction warm lifecycle
  - `server/publish/publishState.ts` — `bumpPublishVersionSerialized`, `registerPostBumpWarm`
  - `server/publish/publishSite.ts`, `server/publish/bakeDataRows.ts`, `server/publish/publishRow.ts` — per-locale bake
  - `src/core/publisher/hreflang.ts` — `buildPageAlternates`, `buildRowAlternates`, `localeOriginFor`
  - `src/core/publisher/localeNav.ts`, `src/modules/base/locale-switcher/` — `base.locale-switcher` visitor-facing language nav, cross-host href matrix
  - `server/publish/sitemap.ts` — `buildSitemaps`, per-domain sitemap partitioning
  - `server/handlers/cms/hole.ts`, `server/publish/holeRuntime.ts` — locale-aware Layer C
  - `server/forms/handler.ts` — `publicFormOriginAllowed`, `originMatchesPublishedLocaleDomain`
  - `src/admin/modals/Settings/sections/LanguagesSection.tsx` — Languages settings UI, `validateLocaleDomain`
  - `server/ai/structured/runStructured.ts`, `errors.ts` — the one-shot structured call primitive
  - `server/ai/translate/{inventory,engine,target,serverApply,bulkRunner,index}.ts` — the translation engine, endpoint dispatch, and bulk scheduler
  - `server/handlers/cms/translate.ts`, `translateRuns.ts` — the per-target and bulk-run endpoints
  - `server/repositories/translationRuns.ts` — `translation_runs` CRUD
  - `src/core/persistence/cmsTranslate.ts` — client wrapper for all four endpoints
  - `src/admin/pages/site/hooks/useTranslatePageAction.ts`, `src/admin/pages/content/hooks/useTranslateEntryAction.ts`, `rowLocaleDraft.ts` — editor/Content-workspace translate flows
  - `src/admin/modals/Settings/sections/useBulkTranslateRun.ts` — bulk-run polling hook
- Gate tests:
  - `src/__tests__/architecture/migration-parity.test.ts`, `src/__tests__/architecture/db-json-column-naming.test.ts`
  - `src/core/page-tree/__tests__/localize.test.ts`, `src/core/page-tree/__tests__/siteSettings.localization.test.ts`
  - `server/publish/__tests__/localeRouting.test.ts`, `server/publish/__tests__/sitemap.test.ts`, `server/publish/__tests__/publishedSnapshotCache.test.ts`
  - `src/__tests__/server/publicRouterLocale.test.ts`, `src/__tests__/server/publicRouterDomain.test.ts`, `src/__tests__/server/publishStaticArtefact.test.ts`, `src/__tests__/server/publishRowLocaleArtefacts.test.ts`
  - `src/core/publisher/__tests__/hreflang.test.ts`, `src/__tests__/publisher/localeSwitcherRender.test.ts`
  - `src/__tests__/server/publicForms.test.ts` — public-form CSRF locale-domain acceptance
  - `src/__tests__/server/holePlaceholder.test.ts`, `src/__tests__/server/holeRouteHandler.test.ts`
  - `src/core/page-tree/__tests__/translationStatus.test.ts`, `src/core/module-engine/__tests__/translatableProp.test.ts`, `src/core/data/__tests__/fields.test.ts`
  - `src/__tests__/editor-store/localeEditing.test.ts`, `localeCanvasOverlay.test.ts`, `translationStatusBadge.test.ts`
  - `src/__tests__/ui/localizePageDialog.test.tsx`, `src/__tests__/dom-panel/layerNodeContextMenu.test.tsx`
  - `server/handlers/cms/data/__tests__/rows.localizations.test.ts`, `src/__tests__/server/siteDocumentSave.test.ts`
  - `server/ai/structured/runStructured.test.ts`, `server/ai/translate/{inventory,engine}.test.ts`
  - `src/core/page-tree/__tests__/mergeLocaleOverridePatch.test.ts`
  - `server/handlers/cms/__tests__/translate.test.ts`, `translateRuns.test.ts`
  - `server/repositories/__tests__/translation-runs-roundtrip.test.ts`, `src/__tests__/server/bulkTranslationRunner.test.ts`
  - `src/__tests__/persistence/cmsTranslateClient.test.ts`, `src/__tests__/settings/settingsSections.test.tsx`
  - `src/admin/pages/content/hooks/__tests__/{rowLocaleDraft,useContentEntryDraft,useTranslateEntryAction}.test.ts`
  - `src/admin/pages/content/components/ContentSettingsPanel/ContentSettingsPanel.test.tsx`, `src/admin/pages/content/components/ContentDocumentCanvas/ContentDocumentCanvas.test.tsx`
