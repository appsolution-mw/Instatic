import { create } from 'zustand'
import { mutative } from 'zustand-mutative'
import { subscribeWithSelector } from 'zustand/middleware'
import type { Page, TranslationStatus } from '@core/page-tree'
import { localizePage, resolveSiteLocales, translationStatusFor } from '@core/page-tree'
import { flattenVCToVirtualPage } from '@core/visualComponents'
import { activeSecondaryLocale, isNodeLocaleUntranslated, hasNodeLocaleOverride, isTranslatablePropKey } from './slices/site/localeGate'
import type { EditorStore } from './types'
import { createSiteSlice } from './slices/siteSlice'
import { createSelectionSlice } from './slices/selectionSlice'
import { createCanvasSlice } from './slices/canvasSlice'
import { createUiSlice } from './slices/uiSlice'
import { createStyleRuleSlice } from './slices/styleRuleSlice'
import { createFilesSlice } from './slices/filesSlice'
import { createVisualComponentsSlice } from './slices/visualComponentsSlice'
import { createSettingsSlice, bindSettingsBridgeStoreApi } from './slices/settingsSlice'
import { createAgentSlice, siteAgentSliceConfig, setAgentStoreApi } from '@site/agent'
import { createSitePanelSlice } from './slices/sitePanelSlice'
import { createClipboardSlice } from './slices/clipboardSlice'
import { createInlineEditSlice } from './slices/inlineEditSlice'
import { createLayoutsSlice } from './slices/layoutsSlice'
import { createSaveTrackingSlice } from './slices/saveTrackingSlice'
import { bindPluginRuntimeStoreApi } from '@core/plugins/runtime'
import { useAdminUi } from '@admin/state/adminUi'
import { readWorkspaceLayout, workspaceFromPathname } from '@admin/state/workspaceLayoutStorage'
import { restoreStoredSiteEditorLayout } from '@site/layout/siteEditorLayoutPersistence'

/**
 * EditorStore — the central Zustand store for the visual editor.
 *
 * Composed of 14 slices (6 canonical Phase 0 + agentSlice + sitePanelSlice + filesSlice + visualComponentsSlice + clipboardSlice + inlineEditSlice + layoutsSlice + saveTrackingSlice):
 *   - siteSlice:        owns SiteDocument (pages, nodes, breakpoints, settings, classes, files)
 *   - selectionSlice:      selectedNodeId, hoveredNodeId
 *   - canvasSlice:         zoom, pan, activeBreakpointId, canvasMode (Constraint #317)
 *   - uiSlice:             panel visibility, unsaved-changes flag, insert picker
 *   - styleRuleSlice:      style-rule (class + ambient) CRUD + node↔class assignment
 *   - filesSlice:          SiteFile CRUD (Contribution #595 / Task #429)
 *   - visualComponentsSlice: VisualComponent CRUD (Contribution #619 / Task #436)
 *   - settingsSlice:       settings modal open/close + active section (Guideline #193/#323)
 *   - agentSlice:          AI Agent Panel state + streaming (Phase D)
 *   - sitePanelSlice:      dependency manifest + site runtime settings
 *   - clipboardSlice:      copy / cut / paste of layer subtrees, persisted editor-wide
 *   - inlineEditSlice:     canvas inline text edit session (double-click to edit)
 *   - layoutsSlice:        user-saved layouts (save / insert / rename / delete)
 *   - saveTrackingSlice:   unsaved-changes flag + patch-derived save-dirty accumulator
 *
 * The combined `EditorStore` type lives in `./types` so each slice can import
 * it without going through this module — that's how the historical
 * store ↔ slice cycles were eliminated.
 *
 * All mutations are wrapped in Mutative for structural sharing.
 * Use subscribeWithSelector for granular Zustand subscriptions without Context re-renders.
 *
 * Constraint #182: The page tree is the single source of truth.
 * No panel may maintain a local copy of node data.
 * Constraint #283/#286: No Anthropic SDK imports in this file or any src/ file.
 */
export type { EditorStore }

export const useEditorStore = create<EditorStore>()(
  subscribeWithSelector(
    // The zustand-mutative middleware gives slice recipes draft-mutation syntax
    // plus structural sharing. enableAutoFreeze keeps the dev guard against
    // accidental external mutation; existing code already tolerates frozen state.
    // Patch-based undo history opts INTO patches per-call via mutative `create`.
    mutative(
      (...args) => ({
        ...createSiteSlice(...args),
        ...createSelectionSlice(...args),
        ...createCanvasSlice(...args),
        ...createUiSlice(...args),
        ...createStyleRuleSlice(...args),
        ...createFilesSlice(...args),
        ...createVisualComponentsSlice(...args),
        ...createSettingsSlice(...args),
        ...createAgentSlice(siteAgentSliceConfig)(...args),
        ...createSitePanelSlice(...args),
        ...createClipboardSlice(...args),
        ...createInlineEditSlice(...args),
        ...createLayoutsSlice(...args),
        ...createSaveTrackingSlice(...args),
      }),
      { enableAutoFreeze: true },
    )
  )
)

// Synchronously hydrate the persisted editor layout (sidebar widths,
// open/closed panel states) from localStorage at module-load time —
// BEFORE the first React render reads the store. Picks the workspace
// to hydrate from based on the current URL pathname so e.g. opening
// `/admin/media` paints with media's saved sidebar state, not site's.
//
// Why this can't live in a `useEffect`: `useEditorLayoutPersistence`
// used to be the sole hydration site, and `useEffect` only runs after
// the first commit. That meant every cold load painted twice — first
// with the in-memory `uiSlice` defaults (e.g. `propertiesPanel.collapsed
// = false`, `width = 360`), then a moment later with the persisted
// state (e.g. `collapsed = true`, `width = 380`). The right sidebar's
// `transition: width 180ms ease` picked up that delta and slid the
// panel in from the default width — producing the layout shift the
// user reported. Running the hydration synchronously here means the
// very first render already sees the persisted state, so no transition
// fires on cold load.
//
// The hook still runs on every canvas-layout mount as a safety net
// (re-applies the layout when the layout component remounts after a
// non-editor route) and owns the write-side `subscribe`.
if (typeof window !== 'undefined') {
  const initialWorkspace = workspaceFromPathname(window.location.pathname) ?? 'site'
  if (initialWorkspace === 'site') {
    restoreStoredSiteEditorLayout(useEditorStore, readWorkspaceLayout('site'))
  }
}

// Wire the live store reference to the agent executor's bridge module so
// `executor.ts` can read/write state without statically importing this file
// (which would re-introduce the executor → store → agentSlice → executor cycle).
setAgentStoreApi(useEditorStore)

// Wire the adminUi ↔ settings bridge in both directions.
//   - `bindSettingsBridgeStoreApi` covers adminUi → editor mirroring so
//     code outside the canvas (SettingsButton in AdminPageLayout) can
//     update the editor's `isSettingsOpen` / `activeSection` without
//     statically importing the editor store.
//   - The `useEditorStore.subscribe` below covers editor → adminUi for
//     code paths that bypass our action wrappers and call `setState`
//     directly (most notably the test fixtures, which set
//     `isSettingsOpen` directly on the store to simulate UI state).
//     Without this, AdminPageLayout's `settingsOpen` gate would miss
//     those direct flips.
bindSettingsBridgeStoreApi(useEditorStore)
// Mirror the canonical settings flag into adminUi so admin-shell layouts
// can subscribe without importing the editor store. This is a one-way
// fan-out: editor → adminUi. The reverse path (admin shell calls
// adminUi.openSettings → mirror back into the editor store) is wired in
// `settingsSlice.bindSettingsBridgeStoreApi` and gated by a re-entrance guard.
useEditorStore.subscribe(
  (state) => ({ open: state.isSettingsOpen, section: state.activeSection }),
  ({ open, section }) => {
    const ui = useAdminUi.getState()
    if (ui.settingsOpen === open && ui.settingsSection === section) return
    if (open) {
      ui.openSettings(section)
    } else {
      ui.closeSettings()
    }
  },
  {
    equalityFn: (a, b) => a.open === b.open && a.section === b.section,
  },
)

// Wire the plugin runtime's editor-store injection so granted plugins
// can call `api.store.read()` / `api.store.transaction()`. The plugin
// runtime intentionally does NOT statically import the editor store
// (that's what made the toolbar's pluginRuntime import drag the store
// into the admin-shell bundle); this binding fills the slot once the
// editor store is constructed.
bindPluginRuntimeStoreApi(useEditorStore)

// ---------------------------------------------------------------------------
// Convenience typed selectors — use these instead of accessing store directly
// to keep component subscriptions granular and avoid unnecessary re-renders.
// ---------------------------------------------------------------------------

// Single-slot memo for the active-page lookup. Zustand re-runs EVERY
// subscriber's selector on every store set, and each canvas NodeRenderer
// mounts several subscriptions that resolve the active page — so an
// unmemoized `pages.find` here costs O(nodes × pages) per store change.
// Keying on (site, activePageId) identity makes the first selector after a
// set pay the O(pages) scan once; every other subscriber in the same sweep
// hits the cache. Mutative copy-on-write replaces `site` exactly when
// anything inside it changes, so invalidation is automatic — and the cached
// page is the same object `find` would return, so subscriber outputs keep
// their referential stability.
let _activePageCache: { site: object; activePageId: string; page: Page | null } | null = null

/** Select the active page from the site (one `pages` scan per store update). */
export const selectActivePage = (s: EditorStore): Page | null => {
  const { site, activePageId } = s
  if (!site || !activePageId) return null
  if (
    _activePageCache &&
    _activePageCache.site === site &&
    _activePageCache.activePageId === activePageId
  ) {
    return _activePageCache.page
  }
  const page = site.pages.find((p) => p.id === activePageId) ?? null
  _activePageCache = { site, activePageId, page }
  return page
}

/** Select whether the docked right sidebar is currently taking layout space. */
export const selectRightSidebarExpanded = (s: EditorStore) =>
  s.propertiesPanelMode === 'docked' &&
  !s.propertiesPanel.collapsed &&
  Boolean(
    s.selectedNodeId ||
      s.selectedSelectorClassId ||
      s.selectedSelectorClassIds.length > 0,
  )

// ---------------------------------------------------------------------------
// selectActiveCanvasPage — VC-aware canvas page selector (Task #438)
//
// When activeDocument is a VC, builds a virtual Page from the VC's rootNode
// tree so NodeRenderer + BreakpointFrame work unchanged.
//
// Memoised via WeakMap keyed on vc (the whole VC object) — Mutative gives a new
// ref on ANY field change (name, params, rootNode…), so the WeakMap
// misses precisely when the VC changes and we rebuild.  Same-reference vc → cache hit.
// ---------------------------------------------------------------------------

/** @internal — module-level WeakMap for stable virtual-page references */
const _vcVirtualPageCache = new WeakMap<object, Page>()

// Single-slot memo for the secondary-locale canvas overlay. `localizePage`
// returns a NEW page object whenever an override applies, so without this every
// NodeRenderer selector sweep would produce a fresh reference and re-render the
// whole tree. Keying on (primaryPage identity, locale) is complete: the primary
// page ref changes on ANY mutation (Mutative copy-on-write, incl. localizations
// which live inside the page), and the locale is the only other input to
// `localizePage`. A locale switch therefore invalidates the slot immediately —
// the stale-overlay bug (wrong-language text lingering after a switch) can't
// occur. Same single-slot rationale as `_activePageCache`: one shared (page,
// locale) per sweep, so the first caller pays and the rest hit the cache.
let _localizedCanvasCache: { page: Page; locale: string; localized: Page } | null = null

/**
 * Select the current canvas document as a Page.
 *
 * - activeDocument === null or kind === 'page': returns the active page. When a
 *   secondary locale is active, the page's `localizations[locale]` overrides are
 *   overlaid onto the tree via `localizePage` so every NodeRenderer previews the
 *   translated copy. In primary mode the returned reference is byte-identical to
 *   `selectActivePage` (existing reference-equality expectations must not break).
 * - activeDocument.kind === 'visualComponent': returns a virtual Page built from the VC's rootNode.
 *   The virtual Page is memoised via WeakMap on vc (the whole VC object) so Zustand's Object.is
 *   check passes between renders when the VC has not mutated.
 */
export const selectActiveCanvasPage = (s: EditorStore): Page | null => {
  const { activeDocument } = s

  if (!activeDocument || activeDocument.kind === 'page') {
    const page = selectActivePage(s)
    if (!page) return null
    const locale = activeSecondaryLocale(s)
    if (locale === null) return page
    if (
      _localizedCanvasCache &&
      _localizedCanvasCache.page === page &&
      _localizedCanvasCache.locale === locale
    ) {
      return _localizedCanvasCache.localized
    }
    const localized = localizePage(page, locale, false)
    _localizedCanvasCache = { page, locale, localized }
    return localized
  }

  if (activeDocument.kind === 'visualComponent') {
    const vc = s.site?.visualComponents?.find(
      (v) => v.id === activeDocument.vcId,
    ) ?? null
    if (!vc) return null

    // WeakMap key: vc object — Mutative gives a new ref on ANY field change (name,
    // params, tree…). Keying on vc.tree would miss renames because Mutative reuses
    // the tree object when only top-level VC fields change (O-2 / CR #666 finding).
    const cached = _vcVirtualPageCache.get(vc as object)
    if (cached) return cached

    const virtualPage = flattenVCToVirtualPage(vc)
    _vcVirtualPageCache.set(vc as object, virtualPage)
    return virtualPage
  }

  return null
}

/**
 * Select whether `nodeId` should render the "untranslated" marker in the canvas.
 *
 * True only when a secondary locale is active on a page document, the node
 * carries a translatable surface, and the PRIMARY page has no override for it
 * yet — see `isNodeLocaleUntranslated`. Resolves to a plain boolean so per-node
 * NodeRenderer memoization stays clean: only rows whose flag flips re-render.
 */
export const selectNodeLocaleUntranslated = (s: EditorStore, nodeId: string): boolean =>
  isNodeLocaleUntranslated(s, nodeId)

/**
 * Select whether `nodeId` has a translation override under the active secondary
 * locale — gates the "Reset translation override" context-menu item so it
 * appears only when there is something to reset. See `hasNodeLocaleOverride`.
 */
export const selectNodeHasLocaleOverride = (s: EditorStore, nodeId: string): boolean =>
  hasNodeLocaleOverride(s, nodeId)

// ---------------------------------------------------------------------------
// selectPageTranslationStatus — Site Explorer per-page translation badges.
//
// Each visible page row's badge subscribes to this selector, so every store set
// re-runs it once per row. Without a memo each run would re-hash that page's
// whole translatable surface. Keyed on page identity: Mutative copy-on-write
// replaces the page reference on ANY change to it (its `localizations` live
// inside the page), so a stale hash is impossible; the stored `locale` guards a
// locale switch on an otherwise-unchanged page. WeakMap so evicted pages are
// collected. Same single-slot-per-input rationale as `_activePageCache`.
// ---------------------------------------------------------------------------

const _pageTranslationStatusCache = new WeakMap<Page, { locale: string; status: TranslationStatus }>()

// Single-slot pages-by-id index. Every mounted explorer page row runs the
// status selector per store set; an unmemoized `pages.find` there is
// O(rows × pages) per sweep. Keyed on `site.pages` identity — Mutative
// copy-on-write replaces the array exactly when any page changes, so the
// first selector after a set rebuilds the index once and the rest of the
// sweep hits it. Same single-slot rationale as `_activePageCache`.
let _pagesByIdCache: { pages: readonly Page[]; byId: Map<string, Page> } | null = null

function pageById(s: EditorStore, pageId: string): Page | undefined {
  const pages = s.site?.pages
  if (!pages) return undefined
  if (!_pagesByIdCache || _pagesByIdCache.pages !== pages) {
    _pagesByIdCache = { pages, byId: new Map(pages.map((p) => [p.id, p])) }
  }
  return _pagesByIdCache.byId.get(pageId)
}

/**
 * Translation status of `pageId` under the active SECONDARY locale, or `null`
 * when no badge should show: primary mode (no secondary locale active), the page
 * is gone, or it is a template. Templates are not directly routable, so their
 * translation state is not surfaced in the explorer. Uses the same registry-bound
 * predicate (`isTranslatablePropKey`) that stamps the source hash, so `current`
 * and `outdated` compare like against like.
 */
export const selectPageTranslationStatus = (
  s: EditorStore,
  pageId: string,
): TranslationStatus | null => {
  const locale = activeSecondaryLocale(s)
  if (locale === null) return null
  const page = pageById(s, pageId)
  if (!page || page.template) return null
  const cached = _pageTranslationStatusCache.get(page)
  if (cached && cached.locale === locale) return cached.status
  const status = translationStatusFor(page, locale, isTranslatablePropKey)
  _pageTranslationStatusCache.set(page, { locale, status })
  return status
}

// Single-slot memo for the active secondary locale's label — every explorer
// page row subscribes to it, and `resolveSiteLocales(...).find` per row per
// sweep is avoidable. Keyed on (settings identity, locale): Mutative replaces
// `settings` when the locale list changes, and the locale code is the only
// other input.
let _localeLabelCache: { settings: object; locale: string; label: string } | null = null

/**
 * Human label of the active secondary locale (e.g. `"Deutsch"`), or `null` in
 * primary mode. Feeds the explorer badge tooltip / accessible name
 * ("Not translated into Deutsch") so the status carries the locale it refers to.
 */
export const selectActiveSecondaryLocaleLabel = (s: EditorStore): string | null => {
  const locale = activeSecondaryLocale(s)
  if (locale === null || !s.site) return null
  const settings = s.site.settings
  if (
    _localeLabelCache &&
    _localeLabelCache.settings === settings &&
    _localeLabelCache.locale === locale
  ) {
    return _localeLabelCache.label
  }
  const label = resolveSiteLocales(settings).find((l) => l.code === locale)?.label ?? locale
  _localeLabelCache = { settings, locale, label }
  return label
}

/**
 * Select the currently selected PageNode.
 *
 * Uses selectActiveCanvasPage so this works in BOTH page mode and VC canvas mode.
 * Without this, PropertiesPanel returns null when a node is
 * selected inside a VC tree (O-1 / CR #666 finding — promoted to MUST-FIX).
 */
export const selectSelectedNode = (s: EditorStore) => {
  if (!s.selectedNodeId) return null
  return selectActiveCanvasPage(s)?.nodes[s.selectedNodeId] ?? null
}

// ---------------------------------------------------------------------------
// Undo / Redo hooks — subscribe only to the flags, not the full site,
// so toolbar buttons re-render only when availability changes.
// ---------------------------------------------------------------------------

/** React hook: returns the undo action. Stable reference (Zustand action). */
export const useUndo = () => useEditorStore((s) => s.undo)

/** React hook: returns the redo action. Stable reference (Zustand action). */
export const useRedo = () => useEditorStore((s) => s.redo)

/** React hook: true when undo is available. */
export const useCanUndo = () => useEditorStore((s) => s.canUndo)

/** React hook: true when redo is available. */
export const useCanRedo = () => useEditorStore((s) => s.canRedo)
