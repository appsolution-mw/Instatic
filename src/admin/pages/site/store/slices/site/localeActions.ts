/**
 * Locale-override actions for the active secondary locale.
 *
 * These manage the page's `localizations[locale]` overlay directly (slug, SEO,
 * per-node override reset, and the AI-translation patch apply), as opposed to
 * `mutateNodeProps`, which redirects translatable PROP writes into the same
 * overlay. Every action is a historic mutation (undoable, save-dirty tracked).
 *
 * `resetNodeLocaleOverride` / `updateLocaleSlug` / `updateLocaleSeo` are no-ops
 * unless a secondary locale is active on a page document
 * (`activeSecondaryLocale`) — they write the ACTIVE locale's overlay.
 * `applyLocaleOverridePatch` is the one exception: it takes `locale` as an
 * explicit argument rather than reading it off `activeSecondaryLocale`, so it
 * works regardless of which locale (if any) is currently being edited — the
 * "Translate page" action can translate into a locale the user isn't even
 * looking at.
 *
 * Pruning rule: an override object that carries no content — no slug, no cells,
 * no non-empty `tree`, no SEO key — is dropped entirely (its `sourceHash` alone
 * is meaningless once the content is gone). When the last locale entry is
 * dropped, the `localizations` bag is kept as an empty `{}` — NOT deleted.
 *
 * Why `{}` and not `delete`: the site-document save layer treats an omitted
 * `localizations` (`undefined`) as "leave the stored column untouched" and an
 * explicit `{}` as "clear it". A page that once had translations and just had
 * its last one cleared MUST persist that clear, or the stored (stale) map
 * survives the save and resurrects the removed translations on the next reload
 * and in publish. `{}` is the explicit-clear signal; `undefined` stays reserved
 * for pages that never carried a translation (omit → untouched).
 */

import { mergeLocaleOverridePatch, normalizePageSlug } from '@core/page-tree'
import type { LocaleContentOverride, Page } from '@core/page-tree'
import { activeSecondaryLocale, resolveActivePageId, stampLocaleSourceHash } from './localeGate'
import type { SiteSlice, SiteSliceHelpers } from './types'

type LocaleActions = Pick<
  SiteSlice,
  'resetNodeLocaleOverride' | 'updateLocaleSlug' | 'updateLocaleSeo' | 'applyLocaleOverridePatch'
>

/** True when an override carries no translatable content (only maybe a hash). */
function isOverrideEmpty(o: LocaleContentOverride): boolean {
  const noSlug = o.slug === undefined
  const noCells = o.cells === undefined || Object.keys(o.cells).length === 0
  const noTree = o.tree === undefined || Object.keys(o.tree).length === 0
  const noSeo = o.seo === undefined || (o.seo.title === undefined && o.seo.description === undefined)
  return noSlug && noCells && noTree && noSeo
}

/**
 * Prune empty sub-objects on the page's override for `locale`, then drop the
 * override — and the whole `localizations` bag — if nothing is left.
 */
function pruneLocaleOverride(page: Page, locale: string): void {
  const entry = page.localizations?.[locale]
  if (!entry || !page.localizations) return
  if (entry.tree && Object.keys(entry.tree).length === 0) delete entry.tree
  if (entry.seo && entry.seo.title === undefined && entry.seo.description === undefined) {
    delete entry.seo
  }
  if (isOverrideEmpty(entry)) delete page.localizations[locale]
  // Intentionally keep an emptied bag as `{}` (never `delete`): `{}` is the
  // save layer's explicit-clear signal, whereas a missing key omits the column
  // and leaves the stored (now-stale) map in place — see the module header.
}

export function createLocaleActions(helpers: SiteSliceHelpers): LocaleActions {
  const { get, mutateSite } = helpers

  return {
    resetNodeLocaleOverride: (nodeId) => {
      const state = get()
      const locale = activeSecondaryLocale(state)
      const pageId = resolveActivePageId(state)
      if (locale === null || pageId === null) return
      mutateSite((site) => {
        const page = site.pages.find((p) => p.id === pageId)
        const nodeBag = page?.localizations?.[locale]?.tree
        if (!page || !nodeBag?.[nodeId]) return false
        delete nodeBag[nodeId]
        pruneLocaleOverride(page, locale)
        return true
      })
    },

    updateLocaleSlug: (pageId, slug) => {
      const locale = activeSecondaryLocale(get())
      if (locale === null) return
      const normalized = normalizePageSlug(slug)
      mutateSite((site) => {
        const page = site.pages.find((p) => p.id === pageId)
        if (!page) return false
        const current = page.localizations?.[locale]?.slug
        if (normalized === '') {
          if (current === undefined) return false
          delete page.localizations![locale].slug
          pruneLocaleOverride(page, locale)
          return true
        }
        if (current === normalized) return false
        if (!page.localizations) page.localizations = {}
        const entry = (page.localizations[locale] ??= {})
        entry.slug = normalized
        // A slug-only override still counts as a translation; stamp the source
        // hash on creation so it derives status `current`, not `outdated`.
        stampLocaleSourceHash(page, entry)
        return true
      })
    },

    updateLocaleSeo: (pageId, patch) => {
      const locale = activeSecondaryLocale(get())
      if (locale === null) return
      mutateSite((site) => {
        const page = site.pages.find((p) => p.id === pageId)
        if (!page) return false
        if (!page.localizations) page.localizations = {}
        const entry = (page.localizations[locale] ??= {})
        const seo = { ...(entry.seo ?? {}) }
        let changed = false
        for (const key of ['title', 'description'] as const) {
          if (!(key in patch)) continue
          const value = patch[key]
          if (value === undefined) continue
          if (value === '') {
            if (seo[key] !== undefined) {
              delete seo[key]
              changed = true
            }
          } else if (seo[key] !== value) {
            seo[key] = value
            changed = true
          }
        }
        if (!changed) {
          // Nothing changed — undo the speculative entry creation above so an
          // empty override never lingers.
          pruneLocaleOverride(page, locale)
          return false
        }
        if (seo.title === undefined && seo.description === undefined) delete entry.seo
        else {
          entry.seo = seo
          // An SEO-only override still counts as a translation; stamp the source
          // hash on creation so it derives status `current`, not `outdated`.
          stampLocaleSourceHash(page, entry)
        }
        pruneLocaleOverride(page, locale)
        return true
      })
    },

    applyLocaleOverridePatch: (pageId, locale, patch) => {
      // Inline-edit collision guard: the translate request is async, so a
      // contentEditable session may have opened on a node/prop this patch is
      // about to overwrite. That session's DOM buffer was seeded PRE-translate;
      // its next onInput/blur would commit stale text right back over the fresh
      // translation. Cancel the colliding session first (cancel semantics: its
      // coalesced typing burst is undone, then the patch lands on the clean
      // base) — with `activeInlineEdit` null, every late DOM event's
      // `applyInlineEditValue`/`endInlineEdit` is a no-op (see inlineEditSlice).
      // Per-node detection: node ids are globally unique, so a nodeId+prop hit
      // in `patch.tree` IS the colliding session; non-colliding sessions on
      // other nodes/props survive untouched.
      const session = get().activeInlineEdit
      if (session && patch.tree?.[session.nodeId]?.[session.prop] !== undefined) {
        get().cancelInlineEdit()
      }
      mutateSite((site) => {
        const page = site.pages.find((p) => p.id === pageId)
        if (!page) return false
        if (!page.localizations) page.localizations = {}
        // Single merge rule shared with the server apply path — see
        // `mergeLocaleOverridePatch`'s doc comment. The patch's `sourceHash` (the
        // primary-copy hash AT TRANSLATION TIME) lands as-is; this action never
        // re-derives it via `stampLocaleSourceHash`, unlike the slug/SEO actions
        // above, which stamp the CURRENT hash on first content because they don't
        // carry one of their own.
        page.localizations[locale] = mergeLocaleOverridePatch(page.localizations[locale], patch)
        pruneLocaleOverride(page, locale)
        return true
      })
    },
  }
}
