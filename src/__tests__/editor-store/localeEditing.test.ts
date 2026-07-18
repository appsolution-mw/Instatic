/**
 * Secondary-locale editing mode (P2-3).
 *
 * When a secondary locale is active AND the active document is a page:
 *   - Translatable prop writes (`updateNodeProps`) are REDIRECTED into
 *     `page.localizations[locale].tree[nodeId][prop]` (node.props untouched).
 *     The first write creating the locale entry stamps `sourceHash`.
 *   - A patch touching any NON-translatable prop is blocked wholesale (toast).
 *   - Every structural op (`insertNode`, `deleteNode`, `moveNode`,
 *     `duplicateNode`, `wrapNode`, `renameNode`, breakpoint overrides, lock /
 *     hide) is blocked with a single toast.
 *   - Redirected writes ride the SAME historic-mutation path → undo/redo works.
 *
 * With `activeLocale === null` (primary) behaviour is identical to before.
 * Switching to a Visual Component document while a secondary locale is active
 * resets the locale to primary (info toast). Locale actions
 * (`resetNodeLocaleOverride`, `updateLocaleSlug`, `updateLocaleSeo`) manage the
 * override layer and prune empty entries.
 */
import { describe, it, expect, beforeEach } from 'bun:test'
import { useEditorStore } from '@site/store/store'
import { DEFAULT_SITE_SETTINGS, translatableSourceHash, translationStatusFor } from '@core/page-tree'
import { registry, isTranslatableProp } from '@core/module-engine'
import type { SiteDocument, SiteSettings } from '@core/page-tree'
import { subscribeToasts, __resetToastBusForTests } from '@ui/components/Toast/toastBus'
import type { Toast } from '@ui/components/Toast/toastBus'
import { makeNode, makePage, makeSite, makeVC } from '../fixtures'

// Register the modules the fixtures reference into the global registry.
import '@modules/base/text'
import '@modules/base/button'
import '@modules/base/container'
import '@modules/base/body'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function localizedSettings(): SiteSettings {
  const settings = structuredClone(DEFAULT_SITE_SETTINGS)
  settings.localization = {
    defaultLocale: 'en',
    locales: [
      { code: 'en', label: 'English', published: true, fallback: 'primary' },
      { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
    ],
  }
  return settings
}

/** A page with a translatable text node and a button (label + href). */
function localizedSite(): SiteDocument {
  const root = makeNode({ id: 'root', moduleId: 'base.body', children: ['text-1', 'btn-1'] })
  const text = makeNode({ id: 'text-1', moduleId: 'base.text', props: { text: 'Hello' } })
  const btn = makeNode({
    id: 'btn-1',
    moduleId: 'base.button',
    props: { label: 'Click', href: '/x' },
    classIds: ['cls-a', 'cls-b'],
  })
  const page = makePage({
    id: 'page-1',
    slug: 'index',
    title: 'Home',
    rootNodeId: 'root',
    nodes: { root, 'text-1': text, 'btn-1': btn },
  })
  return makeSite({
    pages: [page],
    settings: localizedSettings(),
    visualComponents: [makeVC({ id: 'vc-1', name: 'Card' })],
  })
}

let toasts: Toast[] = []
let unsub: (() => void) | null = null

function loadDe(): void {
  useEditorStore.getState().loadSite(localizedSite())
  useEditorStore.getState().setActiveLocale('de')
}

function page() {
  return useEditorStore.getState().site!.pages[0]
}

const isTranslatable = (nodeType: string, propKey: string) =>
  isTranslatableProp(registry.get(nodeType), propKey)

beforeEach(() => {
  __resetToastBusForTests()
  toasts = []
  unsub?.()
  unsub = subscribeToasts((list) => {
    toasts = [...list]
  })
  useEditorStore.setState({
    site: null,
    activePageId: null,
    activeDocument: null,
    activeLocale: null,
    _historyPast: [],
    _historyFuture: [],
    _historyCoalesceKey: null,
    canUndo: false,
    canRedo: false,
    selectedNodeId: null,
    selectedNodeIds: [],
    hoveredNodeId: null,
    hasUnsavedChanges: false,
  })
})

// ---------------------------------------------------------------------------
// setActiveLocale validation
// ---------------------------------------------------------------------------

describe('setActiveLocale', () => {
  it('accepts a known secondary locale', () => {
    useEditorStore.getState().loadSite(localizedSite())
    useEditorStore.getState().setActiveLocale('de')
    expect(useEditorStore.getState().activeLocale).toBe('de')
  })

  it('maps the default locale to null (primary)', () => {
    useEditorStore.getState().loadSite(localizedSite())
    useEditorStore.getState().setActiveLocale('en')
    expect(useEditorStore.getState().activeLocale).toBeNull()
  })

  it('maps an unknown locale to null', () => {
    useEditorStore.getState().loadSite(localizedSite())
    useEditorStore.getState().setActiveLocale('fr')
    expect(useEditorStore.getState().activeLocale).toBeNull()
  })

  it('is reset to null by loadSite', () => {
    loadDe()
    expect(useEditorStore.getState().activeLocale).toBe('de')
    useEditorStore.getState().loadSite(localizedSite())
    expect(useEditorStore.getState().activeLocale).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Prop-write redirection
// ---------------------------------------------------------------------------

describe('secondary-locale prop redirection', () => {
  it('routes a translatable prop into localizations and leaves node.props untouched', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })

    expect(page().nodes['text-1'].props.text).toBe('Hello')
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
  })

  it('stamps sourceHash on the first write creating the locale entry', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    const hash = page().localizations?.de?.sourceHash
    expect(hash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('does not re-stamp sourceHash on a later write', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    const hash = page().localizations!.de!.sourceHash
    useEditorStore.getState().updateNodeProps('btn-1', { label: 'Klick' })
    expect(page().localizations!.de!.sourceHash).toBe(hash)
    expect(page().localizations!.de!.tree!['btn-1'].label).toBe('Klick')
  })

  it('blocks a non-translatable prop and toasts, writing nothing', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('btn-1', { href: '/neu' })

    expect(page().nodes['btn-1'].props.href).toBe('/x')
    expect(page().localizations).toBeUndefined()
    expect(toasts.some((t) => t.kind === 'warning')).toBe(true)
  })

  it('blocks a mixed patch (translatable + non-translatable) wholesale', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('btn-1', { label: 'Klick', href: '/neu' })

    // Neither the primary props nor the override changed.
    expect(page().nodes['btn-1'].props.label).toBe('Click')
    expect(page().localizations).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Structural gating
// ---------------------------------------------------------------------------

describe('secondary-locale structural gating', () => {
  it('blocks insertNode', () => {
    loadDe()
    const before = Object.keys(page().nodes).length
    const id = useEditorStore.getState().insertNode('base.text', {}, 'root')
    expect(id).toBe('')
    expect(Object.keys(page().nodes).length).toBe(before)
    expect(toasts.length).toBeGreaterThan(0)
  })

  it('blocks deleteNode', () => {
    loadDe()
    useEditorStore.getState().deleteNode('text-1')
    expect(page().nodes['text-1']).toBeDefined()
    expect(toasts.length).toBeGreaterThan(0)
  })

  it('blocks moveNode', () => {
    loadDe()
    useEditorStore.getState().moveNode('btn-1', 'root', 0)
    expect(page().nodes.root.children).toEqual(['text-1', 'btn-1'])
  })

  it('blocks duplicateNode', () => {
    loadDe()
    const before = Object.keys(page().nodes).length
    const newId = useEditorStore.getState().duplicateNode('text-1')
    expect(newId).toBe('')
    expect(Object.keys(page().nodes).length).toBe(before)
  })

  it('blocks wrapNode', () => {
    loadDe()
    const before = Object.keys(page().nodes).length
    const wrapper = useEditorStore.getState().wrapNode('text-1', 'base.container')
    expect(wrapper).toBe('')
    expect(Object.keys(page().nodes).length).toBe(before)
  })

  it('blocks renameNode', () => {
    loadDe()
    useEditorStore.getState().renameNode('text-1', 'Renamed')
    expect(page().nodes['text-1'].label).toBeUndefined()
  })

  it('blocks setBreakpointOverride', () => {
    loadDe()
    const bpId = useEditorStore.getState().site!.breakpoints[0].id
    useEditorStore.getState().setBreakpointOverride('text-1', bpId, { fontSize: 20 })
    expect(page().nodes['text-1'].breakpointOverrides[bpId]).toBeUndefined()
  })

  it('blocks addNodeClass, leaving classIds untouched', () => {
    loadDe()
    useEditorStore.getState().addNodeClass('text-1', 'cls-x')
    expect(page().nodes['text-1'].classIds).toEqual([])
    expect(toasts.some((t) => t.kind === 'warning')).toBe(true)
  })

  it('blocks removeNodeClass and reorderNodeClasses', () => {
    loadDe()
    useEditorStore.getState().removeNodeClass('btn-1', 'cls-a')
    useEditorStore.getState().reorderNodeClasses('btn-1', 0, 1)
    expect(page().nodes['btn-1'].classIds).toEqual(['cls-a', 'cls-b'])
    expect(toasts.some((t) => t.kind === 'warning')).toBe(true)
  })

  it('blocks toggleNodeLocked and toggleNodeHidden', () => {
    loadDe()
    useEditorStore.getState().toggleNodeLocked('text-1')
    useEditorStore.getState().toggleNodeHidden('text-1')
    expect(page().nodes['text-1'].locked).toBeFalsy()
    expect(page().nodes['text-1'].hidden).toBeFalsy()
  })
})

// ---------------------------------------------------------------------------
// Primary mode is unaffected (spot checks)
// ---------------------------------------------------------------------------

describe('primary mode (activeLocale null)', () => {
  it('writes translatable props straight to node.props', () => {
    useEditorStore.getState().loadSite(localizedSite())
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hi there' })
    expect(page().nodes['text-1'].props.text).toBe('Hi there')
    expect(page().localizations).toBeUndefined()
  })

  it('allows structural inserts', () => {
    useEditorStore.getState().loadSite(localizedSite())
    const id = useEditorStore.getState().insertNode('base.text', {}, 'root')
    expect(id).not.toBe('')
    expect(page().nodes[id]).toBeDefined()
  })

  it('allows class assignment', () => {
    useEditorStore.getState().loadSite(localizedSite())
    useEditorStore.getState().addNodeClass('text-1', 'cls-x')
    expect(page().nodes['text-1'].classIds).toEqual(['cls-x'])
  })
})

// ---------------------------------------------------------------------------
// Undo / redo of a redirected write
// ---------------------------------------------------------------------------

describe('undo/redo of a redirected write', () => {
  it('restores the previous override value', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    // A write to a different node ends the first coalescing burst, so the next
    // text-1 write is a distinct undo step rather than folding into the first.
    useEditorStore.getState().updateNodeProps('btn-1', { label: 'Klick' })
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Guten Tag' })
    expect(page().localizations!.de!.tree!['text-1'].text).toBe('Guten Tag')

    useEditorStore.getState().undo()
    expect(page().localizations!.de!.tree!['text-1'].text).toBe('Hallo')

    useEditorStore.getState().redo()
    expect(page().localizations!.de!.tree!['text-1'].text).toBe('Guten Tag')
  })

  it('undo of the first write removes the locale entry but keeps a cleared bag', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(page().localizations?.de).toBeDefined()
    useEditorStore.getState().undo()
    // The locale entry is gone…
    expect(page().localizations?.de).toBeUndefined()
    // …but the bag stays `{}` rather than collapsing to `undefined`. Mutative's
    // inverse patch would remove the whole key; `retainClearedLocalizations`
    // re-asserts `{}` so a page that had been saved with a translation gets it
    // cleared (overwrite) on the next save instead of the stored map surviving.
    expect(page().localizations).toEqual({})
  })

  it('redo after that undo restores the override', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    useEditorStore.getState().undo()
    useEditorStore.getState().redo()
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
  })
})

// ---------------------------------------------------------------------------
// Locale actions
// ---------------------------------------------------------------------------

describe('resetNodeLocaleOverride', () => {
  it('deletes the node override and prunes empty structures', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(page().localizations?.de?.tree?.['text-1']).toBeDefined()

    useEditorStore.getState().resetNodeLocaleOverride('text-1')
    // Only that node was translated, so the last locale entry prunes away — but
    // the bag is kept as `{}` (explicit-clear signal for the save layer), never
    // deleted, so a prior-saved translation is actually cleared on the next save.
    expect(page().localizations).toEqual({})
  })

  it('keeps other node overrides when pruning one', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    useEditorStore.getState().updateNodeProps('btn-1', { label: 'Klick' })
    useEditorStore.getState().resetNodeLocaleOverride('text-1')
    expect(page().localizations?.de?.tree?.['text-1']).toBeUndefined()
    expect(page().localizations?.de?.tree?.['btn-1']?.label).toBe('Klick')
  })
})

describe('updateLocaleSlug', () => {
  it('normalizes the slug into the override', () => {
    loadDe()
    useEditorStore.getState().updateLocaleSlug('page-1', 'Our Company')
    expect(page().localizations?.de?.slug).toBe('our-company')
  })

  it('clears the override on empty input and prunes', () => {
    loadDe()
    useEditorStore.getState().updateLocaleSlug('page-1', 'startseite')
    expect(page().localizations?.de?.slug).toBe('startseite')
    useEditorStore.getState().updateLocaleSlug('page-1', '')
    // Cleared to `{}`, not deleted — the save layer needs the explicit-clear bag.
    expect(page().localizations).toEqual({})
  })

  it('stamps sourceHash when a slug-only override creates the locale entry', () => {
    loadDe()
    useEditorStore.getState().updateLocaleSlug('page-1', 'startseite')
    expect(page().localizations?.de?.sourceHash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('derives status "current" (not "outdated") for a slug-only override', () => {
    loadDe()
    useEditorStore.getState().updateLocaleSlug('page-1', 'startseite')
    expect(translationStatusFor(page(), 'de', isTranslatable)).toBe('current')
  })

  it('does not overwrite an existing sourceHash from a prior tree write', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    const hash = page().localizations!.de!.sourceHash
    useEditorStore.getState().updateLocaleSlug('page-1', 'startseite')
    expect(page().localizations!.de!.sourceHash).toBe(hash)
  })
})

describe('updateLocaleSeo', () => {
  it('sets title and description', () => {
    loadDe()
    useEditorStore.getState().updateLocaleSeo('page-1', { title: 'Titel', description: 'Beschreibung' })
    expect(page().localizations?.de?.seo).toEqual({ title: 'Titel', description: 'Beschreibung' })
  })

  it('clears a key on empty string and prunes when fully empty', () => {
    loadDe()
    useEditorStore.getState().updateLocaleSeo('page-1', { title: 'Titel' })
    useEditorStore.getState().updateLocaleSeo('page-1', { title: '' })
    // Cleared to `{}`, not deleted — the save layer needs the explicit-clear bag.
    expect(page().localizations).toEqual({})
  })

  it('stamps sourceHash when an SEO-only override creates the locale entry', () => {
    loadDe()
    useEditorStore.getState().updateLocaleSeo('page-1', { title: 'Titel' })
    expect(page().localizations?.de?.sourceHash).toBe(translatableSourceHash(page(), isTranslatable))
    expect(translationStatusFor(page(), 'de', isTranslatable)).toBe('current')
  })
})

describe('applyLocaleOverridePatch', () => {
  it('applies a translation patch into localizations[locale] as a single write', () => {
    useEditorStore.getState().loadSite(localizedSite())
    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', {
      tree: { 'text-1': { text: 'Hallo' } },
      sourceHash: 'abc123',
    })
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
    expect(page().localizations?.de?.sourceHash).toBe('abc123')
  })

  it('does not require a secondary locale to be active (locale-explicit action)', () => {
    useEditorStore.getState().loadSite(localizedSite())
    expect(useEditorStore.getState().activeLocale).toBeNull()
    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', { slug: 'zuhause', sourceHash: 'h1' })
    expect(page().localizations?.de?.slug).toBe('zuhause')
  })

  it('merges via the shared mergeLocaleOverridePatch rule: an existing override for an untranslated key survives', () => {
    loadDe()
    // Seed an existing translation for btn-1 via the redirect path (mode='missing' scenario).
    useEditorStore.getState().updateNodeProps('btn-1', { label: 'Klick' })

    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', {
      tree: { 'text-1': { text: 'Hallo' } },
      sourceHash: 'server-hash',
    })

    // btn-1's pre-existing translation survives untouched…
    expect(page().localizations?.de?.tree?.['btn-1']?.label).toBe('Klick')
    // …and text-1's newly patched translation is added alongside it.
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
  })

  it('lands the patch sourceHash as-is, never re-stamping it', () => {
    useEditorStore.getState().loadSite(localizedSite())
    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', {
      tree: { 'text-1': { text: 'Hallo' } },
      sourceHash: 'literal-hash-from-server',
    })
    // Not the live hash of the (untranslated) primary page — the patch's own stamp.
    expect(page().localizations?.de?.sourceHash).toBe('literal-hash-from-server')
    expect(page().localizations?.de?.sourceHash).not.toBe(translatableSourceHash(page(), isTranslatable))
  })

  it('is one historic mutation: a single undo restores the pre-patch state', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('btn-1', { label: 'Klick' })
    expect(useEditorStore.getState().canUndo).toBe(true)

    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', {
      tree: { 'text-1': { text: 'Hallo' } },
      slug: 'zuhause',
      sourceHash: 'new-hash',
    })
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
    expect(page().localizations?.de?.slug).toBe('zuhause')

    useEditorStore.getState().undo()

    // The patch's additions are gone…
    expect(page().localizations?.de?.tree?.['text-1']).toBeUndefined()
    expect(page().localizations?.de?.slug).toBeUndefined()
    // …but the prior (separate) translation step is untouched.
    expect(page().localizations?.de?.tree?.['btn-1']?.label).toBe('Klick')

    useEditorStore.getState().redo()
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
    expect(page().localizations?.de?.slug).toBe('zuhause')
  })

  it('is a no-op when the page id does not resolve', () => {
    useEditorStore.getState().loadSite(localizedSite())
    const canUndoBefore = useEditorStore.getState().canUndo
    useEditorStore.getState().applyLocaleOverridePatch('missing-page', 'de', { sourceHash: 'x' })
    expect(useEditorStore.getState().canUndo).toBe(canUndoBefore)
    expect(page().localizations).toBeUndefined()
  })

  // -------------------------------------------------------------------------
  // Inline-edit collision guard: the async translate patch must cancel an
  // open contentEditable session on a node/prop it overwrites, so the
  // session's stale (pre-translate) buffer can never commit over the fresh
  // translation via a late onInput/blur.
  // -------------------------------------------------------------------------

  function bpId(): string {
    return useEditorStore.getState().site!.breakpoints[0].id
  }

  it('cancels a colliding inline-edit session and lands the translation', () => {
    loadDe()
    // Open an inline session on text-1 and type (live-commits into the de override).
    useEditorStore.getState().startInlineEdit('text-1', bpId())
    expect(useEditorStore.getState().activeInlineEdit?.nodeId).toBe('text-1')
    useEditorStore.getState().applyInlineEditValue('stale typing')
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('stale typing')

    // The translate patch for the SAME node/prop arrives (async).
    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', {
      tree: { 'text-1': { text: 'Hallo' } },
      sourceHash: 'server-hash',
    })

    // Session ended (cancel semantics), translation landed.
    expect(useEditorStore.getState().activeInlineEdit).toBeNull()
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
  })

  it('makes the post-apply DOM commit path a no-op: late onInput/blur cannot restore stale text', () => {
    loadDe()
    useEditorStore.getState().startInlineEdit('text-1', bpId())
    useEditorStore.getState().applyInlineEditValue('stale typing')
    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', {
      tree: { 'text-1': { text: 'Hallo' } },
      sourceHash: 'server-hash',
    })

    // Simulate the contentEditable's late events firing after the apply
    // (onInput → applyInlineEditValue with the stale DOM buffer, then
    // onBlur → endInlineEdit) — both must be no-ops with the session closed.
    useEditorStore.getState().applyInlineEditValue('stale typing')
    useEditorStore.getState().endInlineEdit()

    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
    expect(useEditorStore.getState().activeInlineEdit).toBeNull()
  })

  it('leaves a NON-colliding inline session open (different node untouched by the patch)', () => {
    loadDe()
    // Session on btn-1's label; the patch only touches text-1.
    useEditorStore.getState().startInlineEdit('btn-1', bpId())
    const session = useEditorStore.getState().activeInlineEdit
    // base.button may not declare inlineTextEdit — only assert when a session
    // actually opened (the guard must not close sessions the patch misses).
    useEditorStore.getState().applyLocaleOverridePatch('page-1', 'de', {
      tree: { 'text-1': { text: 'Hallo' } },
      sourceHash: 'server-hash',
    })
    expect(useEditorStore.getState().activeInlineEdit).toEqual(session)
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
  })
})

// ---------------------------------------------------------------------------
// Structural-gate bypasses (paste / componentize / whole-site import)
// ---------------------------------------------------------------------------

describe('secondary-locale structural-gate bypasses', () => {
  it('blocks pasteNode, leaving the tree untouched, and toasts', () => {
    // Copy in PRIMARY mode so the clipboard is populated…
    useEditorStore.getState().loadSite(localizedSite())
    expect(useEditorStore.getState().copyNode('btn-1')).toBe(true)
    // …then switch to a secondary locale and attempt to paste.
    useEditorStore.getState().setActiveLocale('de')
    const before = Object.keys(page().nodes).length

    const result = useEditorStore.getState().pasteNode('root')
    expect(result).toBeNull()
    expect(Object.keys(page().nodes).length).toBe(before)
    expect(toasts.some((t) => t.kind === 'warning')).toBe(true)
  })

  it('blocks convertNodeToComponent, leaving the VC roster untouched, and toasts', () => {
    loadDe()
    const before = useEditorStore.getState().site!.visualComponents.length
    const newId = useEditorStore.getState().convertNodeToComponent('text-1', 'Extracted')
    expect(newId).toBe('')
    expect(useEditorStore.getState().site!.visualComponents.length).toBe(before)
    expect(toasts.some((t) => t.kind === 'warning')).toBe(true)
  })

  it('resets to the primary language before a whole-site import, and toasts', () => {
    loadDe()
    expect(useEditorStore.getState().activeLocale).toBe('de')

    const ok = useEditorStore.getState().mutateAllPagesAndSite((_site, helpers) => {
      helpers.addStyleRule({ kind: 'class', name: 'imported', selector: '.imported', order: 0, styles: {}, contextStyles: {} })
      return true
    })

    expect(ok).toBe(true)
    // Import applied to the primary document, and the locale reset to primary.
    expect(useEditorStore.getState().activeLocale).toBeNull()
    expect(
      Object.values(useEditorStore.getState().site!.styleRules).some((r) => r.name === 'imported'),
    ).toBe(true)
    expect(toasts.some((t) => t.kind === 'info')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// VC-document switch resets the locale
// ---------------------------------------------------------------------------

describe('VC document switch', () => {
  it('resets activeLocale to null with an info toast', () => {
    loadDe()
    useEditorStore.getState().setActiveDocument({ kind: 'visualComponent', vcId: 'vc-1' })
    expect(useEditorStore.getState().activeLocale).toBeNull()
    expect(toasts.some((t) => t.kind === 'info')).toBe(true)
  })

  it('VC tree mutations behave normally after the reset', () => {
    loadDe()
    useEditorStore.getState().setActiveDocument({ kind: 'visualComponent', vcId: 'vc-1' })
    const vcRoot = useEditorStore.getState().site!.visualComponents[0].tree.rootNodeId
    const id = useEditorStore.getState().insertNode('base.text', {}, vcRoot)
    expect(id).not.toBe('')
  })
})
