/**
 * useLocalizePageDialog — state + wiring for the per-locale page URL/SEO dialog.
 *
 * Keeps the localization editing surface (P2-6) out of `SiteExplorerPanel` so
 * that panel stays focused on the explorer tree. Exposes:
 *
 *   - `activeSecondaryLocale` — the active non-default locale, or `null`. Gates
 *     whether the page context menu offers a "Localize" action at all. Mirrors
 *     the store's `updateLocaleSlug` / `updateLocaleSeo` gate (never the default
 *     locale, never while a Visual Component is the active document).
 *   - `openLocalize(page)` — open the dialog for a page.
 *   - `dialog` — the rendered dialog element (or `null`).
 */

import { createElement, useState, type ReactElement } from 'react'
import type { Page, ResolvedLocale } from '@core/page-tree'
import { resolveSiteLocales } from '@core/page-tree'
import { selectPageTranslationStatus, useEditorStore } from '@site/store/store'
import { translatePageActionFor, useTranslatePageAction } from '@site/hooks/useTranslatePageAction'
import { LocalizePageDialog, type LocalizePagePayload } from '@admin/shared/dialogs/LocalizePageDialog'

interface UseLocalizePageDialog {
  activeSecondaryLocale: ResolvedLocale | null
  openLocalize: (page: Page) => void
  dialog: ReactElement | null
}

export function useLocalizePageDialog(pages: Page[]): UseLocalizePageDialog {
  const site = useEditorStore((s) => s.site)
  const activeDocument = useEditorStore((s) => s.activeDocument)
  const activeLocale = useEditorStore((s) => s.activeLocale)
  const updateLocaleSlug = useEditorStore((s) => s.updateLocaleSlug)
  const updateLocaleSeo = useEditorStore((s) => s.updateLocaleSeo)
  const [target, setTarget] = useState<Page | null>(null)

  const activeSecondaryLocale = site && activeLocale && activeDocument?.kind !== 'visualComponent'
    ? resolveSiteLocales(site.settings).find((l) => l.code === activeLocale && !l.isDefault) ?? null
    : null

  // `selectPageTranslationStatus` is scoped to the ACTIVE secondary locale,
  // which matches this dialog's own gate (it only ever opens for one) — so no
  // extra locale plumbing is needed to derive the Translate button's status.
  const translationStatus = useEditorStore((s) =>
    target ? selectPageTranslationStatus(s, target.id) : null,
  )
  const translateAction = translatePageActionFor(translationStatus)
  const { busy: translating, translate } = useTranslatePageAction()

  function handleSave(payload: LocalizePagePayload) {
    if (!target) return
    // Both writes are no-ops unless a secondary locale is active on a page
    // document; empty values clear their respective overrides.
    updateLocaleSlug(target.id, payload.slug)
    updateLocaleSeo(target.id, { title: payload.seoTitle, description: payload.seoDescription })
    setTarget(null)
  }

  function handleTranslate() {
    if (!target || !activeSecondaryLocale || !translateAction) return
    // Close on success — the dialog's local slug/SEO input state was seeded
    // from the pre-translate override and would go stale against the
    // newly-applied patch (a subsequent Save could clobber it). Stays open on
    // error so the user can retry (`useTranslatePageAction` only invokes this
    // once the request settles WITHOUT an error).
    translate(target.id, activeSecondaryLocale.code, activeSecondaryLocale.label, translateAction.mode, () =>
      setTarget(null),
    )
  }

  const dialog = target && activeSecondaryLocale
    ? createElement(LocalizePageDialog, {
        page: target,
        pages,
        localeCode: activeSecondaryLocale.code,
        localeLabel: activeSecondaryLocale.label,
        onCancel: () => setTarget(null),
        onSave: handleSave,
        translateAction,
        translating,
        onTranslate: handleTranslate,
      })
    : null

  return { activeSecondaryLocale, openLocalize: setTarget, dialog }
}
