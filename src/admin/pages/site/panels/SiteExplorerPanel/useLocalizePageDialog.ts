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
import { useEditorStore } from '@site/store/store'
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

  function handleSave(payload: LocalizePagePayload) {
    if (!target) return
    // Both writes are no-ops unless a secondary locale is active on a page
    // document; empty values clear their respective overrides.
    updateLocaleSlug(target.id, payload.slug)
    updateLocaleSeo(target.id, { title: payload.seoTitle, description: payload.seoDescription })
    setTarget(null)
  }

  const dialog = target && activeSecondaryLocale
    ? createElement(LocalizePageDialog, {
        page: target,
        pages,
        localeCode: activeSecondaryLocale.code,
        localeLabel: activeSecondaryLocale.label,
        onCancel: () => setTarget(null),
        onSave: handleSave,
      })
    : null

  return { activeSecondaryLocale, openLocalize: setTarget, dialog }
}
