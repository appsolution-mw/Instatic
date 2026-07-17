/**
 * Locale-aware editing gate.
 *
 * The single seam that knows how secondary-locale editing differs from primary
 * editing. It answers two questions and owns one write path:
 *
 *   - `activeSecondaryLocale(state)` — is a secondary locale active on a page
 *     document? Every gated behaviour keys off this one predicate.
 *   - `resolveActivePageId(state)`   — which page does the active document point
 *     at? (Locale actions need the id without resolving the tree.)
 *   - `buildMutateNodeProps(...)`    — the prop-write choke point: primary mode
 *     writes `node.props`; secondary mode redirects translatable props into the
 *     page's `localizations[locale]` overlay and blocks non-translatable ones.
 *
 * Structural gating lives in `helpers.ts` (the `mutateActiveTree*` wrappers),
 * which consult `activeSecondaryLocale` + `toastStructureBlocked` here. Keeping
 * the locale logic in this module keeps the 11 tree-mutation actions and the
 * generic mutation helpers locale-naive.
 */

import type { Draft } from 'mutative'
import type { LocaleContentOverride, NodeTree, Page, PageNode } from '@core/page-tree'
import { resolveSiteLocales, translatableSourceHash, updateNodeProps as applyNodeProps } from '@core/page-tree'
import { registry, isTranslatableProp } from '@core/module-engine'
import { pushToast } from '@ui/components/Toast'
import type { EditorStore } from '@site/store/types'
import type { SiteMutationResult } from './types'

/**
 * The id of the page the active document points at, or `null` when a Visual
 * Component (or nothing) is active. Mirrors the page-mode branch of
 * `resolveActiveTreeTarget` without resolving the tree.
 */
export function resolveActivePageId(
  state: Pick<EditorStore, 'activeDocument' | 'activePageId'>,
): string | null {
  const { activeDocument, activePageId } = state
  if (activeDocument?.kind === 'visualComponent') return null
  return activeDocument?.kind === 'page' ? activeDocument.pageId : activePageId
}

/**
 * The active SECONDARY locale for the current page document, or `null`.
 *
 * Returns a non-null code ONLY when: a site is loaded, `activeLocale` is set,
 * the active document is a page (never a Visual Component), and the code still
 * resolves to a known, non-default locale in `site.settings`. The last check is
 * the defence against a locale removed from settings while it was active — it
 * silently degrades to primary editing rather than gating writes against a
 * locale that no longer exists.
 */
export function activeSecondaryLocale(
  state: Pick<EditorStore, 'site' | 'activeDocument' | 'activePageId' | 'activeLocale'>,
): string | null {
  const { site, activeDocument, activeLocale } = state
  if (!site || !activeLocale) return null
  if (activeDocument?.kind === 'visualComponent') return null
  const match = resolveSiteLocales(site.settings).find((l) => l.code === activeLocale)
  return match && !match.isDefault ? activeLocale : null
}

/**
 * Registry-bound translatable-prop predicate: a prop is translatable when its
 * module's control is text-like. Unregistered modules yield `false`. Exported so
 * the store's translation-status selectors compose the identical predicate the
 * prop-write redirect and `stampLocaleSourceHash` use — a divergent predicate
 * would make a page read `outdated` forever against a hash it can never match.
 */
export function isTranslatablePropKey(nodeType: string, propKey: string): boolean {
  return isTranslatableProp(registry.get(nodeType), propKey)
}

/**
 * Stamp the primary translatable-surface hash onto a locale override the first
 * time it gains content (`sourceHash === undefined`), so translation status can
 * later detect primary-copy drift. This is the single stamping rule shared by
 * every write that CREATES a locale entry — the prop-write redirect here and the
 * slug/SEO locale actions — so a slug-only or SEO-only translation is treated as
 * `current`, not perpetually `outdated`. The write that calls this never changes
 * the primary props, so hashing the (draft) page is correct. Idempotent: a
 * second call on an already-stamped entry is a no-op.
 */
export function stampLocaleSourceHash(page: Page, entry: LocaleContentOverride): void {
  if (entry.sourceHash === undefined) {
    entry.sourceHash = translatableSourceHash(page, isTranslatablePropKey)
  }
}

/**
 * True when a node carries at least one string-valued translatable prop — i.e.
 * it holds copy a translator would localize. Nodes with no translatable surface
 * (containers, images, structural wrappers) return `false` and are therefore
 * never flagged as untranslated. Mirrors the surface `canonicalTranslatableJson`
 * hashes: only string-valued translatable props count.
 */
function nodeHasTranslatableSurface(node: PageNode): boolean {
  return Object.keys(node.props).some(
    (key) => typeof node.props[key] === 'string' && isTranslatablePropKey(node.moduleId, key),
  )
}

/**
 * The EFFECTIVE value of a node prop under the active locale: the secondary
 * locale's override when one exists, else the primary `node.props` value.
 *
 * This is the read-side twin of `buildMutateNodeProps`' redirect — anything that
 * seeds an edit session from "the value the user is looking at" (inline text
 * editing, and any future field editors) MUST read through here. Seeding from
 * primary `node.props` while a translation override exists would replace the
 * translated copy on screen with primary text and then commit THAT back as the
 * override — silently destroying the existing translation.
 *
 * This mirrors, per-prop, the canonical resolution rule the publisher applies
 * whole-page in `localizePage` (`@core/page-tree`): override value wins over the
 * primary `node.props` value. Keep the two in lockstep.
 */
export function effectiveNodePropValue(
  state: Pick<EditorStore, 'site' | 'activeDocument' | 'activePageId' | 'activeLocale'>,
  node: PageNode,
  propKey: string,
): unknown {
  const locale = activeSecondaryLocale(state)
  if (locale !== null) {
    const pageId = resolveActivePageId(state)
    const page = pageId ? state.site?.pages.find((p) => p.id === pageId) : undefined
    const overrides = page?.localizations?.[locale]?.tree?.[node.id]
    if (overrides && propKey in overrides) return overrides[propKey]
  }
  return node.props[propKey]
}

/**
 * True when `nodeId` should be marked "untranslated" in the canvas: a secondary
 * locale is active on a page document, the node has a translatable surface, and
 * the PRIMARY page has no override entry for it yet.
 *
 * The override lookup reads the PRIMARY page's `localizations` (never the
 * overlaid canvas node) so the mark reflects real translation state, not the
 * copy that `localizePage` merged in. A node whose override was reset (empty
 * entry pruned away) reverts to untranslated automatically.
 */
export function isNodeLocaleUntranslated(
  state: Pick<EditorStore, 'site' | 'activeDocument' | 'activePageId' | 'activeLocale'>,
  nodeId: string,
): boolean {
  const locale = activeSecondaryLocale(state)
  if (locale === null) return false
  const pageId = resolveActivePageId(state)
  if (!pageId) return false
  const page = state.site?.pages.find((p) => p.id === pageId)
  const node = page?.nodes[nodeId]
  if (!node) return false
  if (!nodeHasTranslatableSurface(node)) return false
  return page!.localizations?.[locale]?.tree?.[nodeId] === undefined
}

/**
 * True when a secondary locale is active on a page document AND the primary
 * page carries a translation override entry for `nodeId`. Drives the
 * "Reset translation override" affordance — visible only when there is
 * actually an override to reset. Reads the PRIMARY page's `localizations`
 * (never the overlaid canvas node), the same source `resetNodeLocaleOverride`
 * writes to, so the menu item's visibility tracks real override state.
 */
export function hasNodeLocaleOverride(
  state: Pick<EditorStore, 'site' | 'activeDocument' | 'activePageId' | 'activeLocale'>,
  nodeId: string,
): boolean {
  const locale = activeSecondaryLocale(state)
  if (locale === null) return false
  const pageId = resolveActivePageId(state)
  if (!pageId) return false
  const page = state.site?.pages.find((p) => p.id === pageId)
  return page?.localizations?.[locale]?.tree?.[nodeId] !== undefined
}

/** True when `patch` would change at least one field of `current`. */
function recordPatchChanges(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): boolean {
  return Object.entries(patch).some(([key, value]) => !Object.is(current[key], value))
}

/** One toast for a structural edit attempted while a secondary locale is active. */
export function toastStructureBlocked(): void {
  pushToast({
    kind: 'warning',
    title: 'Structure is edited in the primary language',
    body: 'Switch to the primary language to change layout, structure, or styles.',
    location: 'site-editor',
  })
}

/** One toast for a non-translatable prop edited while a secondary locale is active. */
function toastNonTranslatableBlocked(): void {
  pushToast({
    kind: 'warning',
    title: 'This field is not translatable',
    body: 'Only text content can be translated. Switch to the primary language to edit this field.',
    location: 'site-editor',
  })
}

interface MutateNodePropsDeps {
  get: () => EditorStore
  runHistoricMutation: (
    recipe: (draft: Draft<EditorStore>) => SiteMutationResult,
    coalesceKey: string | null,
  ) => boolean
  runActiveTreeRecipe: (
    draft: Draft<EditorStore>,
    fn: (tree: NodeTree<PageNode>) => SiteMutationResult,
  ) => SiteMutationResult
  resolveActiveTreeTarget: (
    state: Pick<EditorStore, 'site' | 'activeDocument' | 'activePageId'>,
  ) => { tree: NodeTree<PageNode>; vc: unknown } | null
}

/**
 * Build the prop-write choke point (`updateNodeProps`).
 *
 * PRIMARY mode behaves exactly like the old inline recipe — writes land in
 * `node.props`. SECONDARY-locale page mode REDIRECTS translatable props into the
 * page's `localizations[locale].tree[nodeId]` overlay (primary `node.props`
 * untouched) and blocks the whole patch — one toast, no partial write — if it
 * touches any non-translatable prop. Both paths ride `runHistoricMutation`, so
 * undo/redo and save-dirty tracking cover the overlay automatically (it lives on
 * the page inside `site`).
 */
export function buildMutateNodeProps(deps: MutateNodePropsDeps) {
  const { get, runHistoricMutation, runActiveTreeRecipe, resolveActiveTreeTarget } = deps

  return function mutateNodeProps(
    nodeId: string,
    patch: Record<string, unknown>,
    opts?: { coalesceKey?: string },
  ): boolean {
    const locale = activeSecondaryLocale(get())
    if (locale === null) {
      return runHistoricMutation(
        (draft) =>
          runActiveTreeRecipe(draft, (tree) => {
            const node = tree.nodes[nodeId]
            if (!node) throw new Error(`[PageTree] Node "${nodeId}" not found`)
            if (!recordPatchChanges(node.props, patch)) return false
            applyNodeProps(tree, nodeId, patch)
            return true
          }),
        opts?.coalesceKey ?? null,
      )
    }

    // Secondary locale: classify against the live node's module. A patch that
    // touches ANY non-translatable prop is rejected wholesale — never a partial
    // write.
    const target = resolveActiveTreeTarget(get())
    const node = target?.tree.nodes[nodeId]
    if (!node) return false
    const keys = Object.keys(patch)
    if (keys.some((key) => !isTranslatablePropKey(node.moduleId, key))) {
      toastNonTranslatableBlocked()
      return false
    }

    // Coalesce per (locale, node, prop) so a typing burst in one language never
    // folds into another language's — or the primary's — undo step.
    const coalesceKey = opts?.coalesceKey ? `locale:${locale}:${opts.coalesceKey}` : null
    const pageId = (target!.tree as Page).id
    return runHistoricMutation((draft) => {
      const page = draft.site!.pages.find((p) => p.id === pageId)
      if (!page) return false
      if (!page.localizations) page.localizations = {}
      const entry = (page.localizations[locale] ??= {})
      const treeBag = (entry.tree ??= {})
      const nodeBag = (treeBag[nodeId] ??= {})
      let changed = false
      for (const [key, value] of Object.entries(patch)) {
        if (!Object.is(nodeBag[key], value)) {
          nodeBag[key] = value
          changed = true
        }
      }
      if (!changed) return false
      stampLocaleSourceHash(page, entry)
      return true
    }, coalesceKey)
  }
}
