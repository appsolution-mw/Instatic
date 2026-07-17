/**
 * LocaleSwitcher — the canvas "editing language" switcher.
 *
 * Mirrors `CanvasContextSelector`'s pill + `ContextMenu` shape, but on the
 * content axis rather than the style/viewport axis. It lists every configured
 * locale (the default marked, unpublished ones flagged) and drives
 * `activeLocale`: picking the default resets to primary editing
 * (`setActiveLocale(null)`), picking a secondary locale routes translatable
 * prop writes into that locale's overlay (`setActiveLocale(code)`).
 *
 * Hidden entirely for single-locale sites — `resolveSiteLocales` always returns
 * at least one entry, so `< 2` means "no translation to author". The component
 * self-guards on its data (like `CanvasContextSelector` returning null for zero
 * breakpoints), so callers only need the chrome-visibility gate.
 */
import { useRef, useState, type SyntheticEvent } from 'react'
import { useEditorStore } from '@site/store/store'
import type { ResolvedLocale, SiteSettings } from '@core/page-tree'
import { resolveSiteLocales } from '@core/page-tree'
import { ContextMenu, ContextMenuItem } from '@ui/components/ContextMenu'
import { Button } from '@ui/components/Button'
import { GlobeSolidIcon } from 'pixel-art-icons/icons/globe-solid'
import { ChevronDownIcon } from 'pixel-art-icons/icons/chevron-down'
import { cn } from '@ui/cn'
import styles from './LocaleSwitcher.module.css'

// Stable empty fallback so the settings selector keeps a reference-stable
// identity when the site is absent — `resolveSiteLocales` builds a fresh array
// each call, so it is computed in the render body from the stable `settings`
// object, never inside a Zustand selector (Guideline #239 — a selector that
// returns a fresh array every render loops useSyncExternalStore).
const EMPTY_LOCALES: ReadonlyArray<ResolvedLocale> = []

function resolveLocales(settings: SiteSettings | null): ReadonlyArray<ResolvedLocale> {
  return settings ? resolveSiteLocales(settings) : EMPTY_LOCALES
}

export function LocaleSwitcher() {
  const settings = useEditorStore((s) => s.site?.settings ?? null)
  const activeLocale = useEditorStore((s) => s.activeLocale)
  const setActiveLocale = useEditorStore((s) => s.setActiveLocale)

  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const stopCanvasInteraction = (event: SyntheticEvent) => {
    event.stopPropagation()
  }

  const locales = resolveLocales(settings)
  if (locales.length < 2) return null

  const defaultLocale = locales.find((l) => l.isDefault) ?? locales[0]
  // `activeLocale === null` means primary; a non-null value is a validated
  // secondary code (the store rejects unknown/default codes). Fall back to the
  // default when it doesn't match a secondary locale, so the pill never shows a
  // stale language.
  const activeResolved =
    (activeLocale !== null ? locales.find((l) => l.code === activeLocale && !l.isDefault) : undefined) ??
    defaultLocale

  const closeMenu = () => setMenuOpen(false)

  return (
    <div
      className={styles.shell}
      data-testid="locale-switcher"
      onClick={stopCanvasInteraction}
      onMouseDown={stopCanvasInteraction}
      aria-label="Editing language"
    >
      <div className={styles.notch}>
        <Button
          ref={triggerRef}
          variant="ghost"
          size="micro"
          className={styles.triggerPill}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`Editing language: ${activeResolved.label}`}
          tooltip="Editing language"
          onClick={() => setMenuOpen((v) => !v)}
        >
          <GlobeSolidIcon size={12} aria-hidden="true" />
          <span className={styles.triggerLabel}>{activeResolved.label}</span>
          <ChevronDownIcon size={10} aria-hidden="true" />
        </Button>
      </div>

      {menuOpen && (
        <ContextMenu
          ariaLabel="Editing language"
          anchorRef={triggerRef}
          triggerRef={triggerRef}
          onClose={closeMenu}
          minWidth={220}
          side="bottom"
          align="end"
          menuClassName={styles.menuPanel}
        >
          {locales.map((loc) => {
            const isActive = loc.code === activeResolved.code
            const detail = loc.isDefault ? 'Default' : loc.published ? loc.code : 'Not published'
            return (
              <ContextMenuItem
                key={loc.code}
                className={cn(styles.menuRowMain, isActive && styles.menuRowActive)}
                aria-current={isActive ? 'true' : undefined}
                onClick={() => { setActiveLocale(loc.isDefault ? null : loc.code); closeMenu() }}
              >
                <GlobeSolidIcon size={12} aria-hidden="true" />
                <span className={styles.rowLabel}>{loc.label}</span>
                <span className={styles.rowDetail}>{detail}</span>
              </ContextMenuItem>
            )
          })}
        </ContextMenu>
      )}
    </div>
  )
}
