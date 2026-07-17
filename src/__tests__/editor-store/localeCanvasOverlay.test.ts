/**
 * Localized canvas rendering + untranslated marking (P2-4).
 *
 * The canvas renders through `selectActiveCanvasPage`. When a secondary locale
 * is active on a page document, the selector overlays the page's
 * `localizations[locale]` tree so every NodeRenderer previews the translated
 * copy — while the PRIMARY page (`selectActivePage`) is left byte-identical.
 *
 * `selectNodeLocaleUntranslated` marks a node as untranslated when a secondary
 * locale is active, the node carries at least one translatable prop, and the
 * PRIMARY page has no override entry for it yet. NodeRenderer stamps
 * `data-locale-untranslated="true"` from this selector so the achromatic tint
 * lands in the canvas.
 */
import { describe, it, expect, beforeEach } from 'bun:test'
import {
  useEditorStore,
  selectActivePage,
  selectActiveCanvasPage,
  selectNodeLocaleUntranslated,
  selectNodeHasLocaleOverride,
} from '@site/store/store'
import { DEFAULT_SITE_SETTINGS } from '@core/page-tree'
import type { SiteDocument, SiteSettings } from '@core/page-tree'
import { __resetToastBusForTests } from '@ui/components/Toast/toastBus'
import { makeNode, makePage, makeSite, makeVC } from '../fixtures'

// Register the modules the fixtures reference into the global registry.
import '@modules/base/text'
import '@modules/base/button'
import '@modules/base/container'
import '@modules/base/body'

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

/** Page with a translatable text node, a button (label+href), and a container. */
function localizedSite(): SiteDocument {
  const root = makeNode({ id: 'root', moduleId: 'base.body', children: ['text-1', 'btn-1', 'box-1'] })
  const text = makeNode({ id: 'text-1', moduleId: 'base.text', props: { text: 'Hello' } })
  const btn = makeNode({ id: 'btn-1', moduleId: 'base.button', props: { label: 'Click', href: '/x' } })
  const box = makeNode({ id: 'box-1', moduleId: 'base.container' })
  const page = makePage({
    id: 'page-1',
    slug: 'index',
    title: 'Home',
    rootNodeId: 'root',
    nodes: { root, 'text-1': text, 'btn-1': btn, 'box-1': box },
  })
  return makeSite({
    pages: [page],
    settings: localizedSettings(),
    visualComponents: [makeVC({ id: 'vc-1', name: 'Card' })],
  })
}

function loadDe(): void {
  useEditorStore.getState().loadSite(localizedSite())
  useEditorStore.getState().setActiveLocale('de')
}

function page() {
  return useEditorStore.getState().site!.pages[0]
}

beforeEach(() => {
  __resetToastBusForTests()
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
    activeInlineEdit: null,
  })
})

// ---------------------------------------------------------------------------
// selectActiveCanvasPage overlay
// ---------------------------------------------------------------------------

describe('selectActiveCanvasPage — secondary-locale overlay', () => {
  it('overlays translatable overrides onto the rendered tree', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })

    const canvas = selectActiveCanvasPage(useEditorStore.getState())
    expect(canvas!.nodes['text-1'].props.text).toBe('Hallo')
    // Primary page is untouched — the override never mutates node.props.
    expect(selectActivePage(useEditorStore.getState())!.nodes['text-1'].props.text).toBe('Hello')
  })

  it('leaves nodes without an override at their primary copy', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    const canvas = selectActiveCanvasPage(useEditorStore.getState())
    expect(canvas!.nodes['btn-1'].props.label).toBe('Click')
  })

  it('primary mode returns the SAME reference as selectActivePage (byte-identity)', () => {
    useEditorStore.getState().loadSite(localizedSite())
    const s = useEditorStore.getState()
    expect(selectActiveCanvasPage(s)).toBe(selectActivePage(s))
  })

  it('memoizes: repeated calls in secondary mode return the same reference', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    const a = selectActiveCanvasPage(useEditorStore.getState())
    const b = selectActiveCanvasPage(useEditorStore.getState())
    expect(a).toBe(b)
  })

  it('keys the memo on activeLocale — a locale switch changes the output', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    const secondary = selectActiveCanvasPage(useEditorStore.getState())
    expect(secondary!.nodes['text-1'].props.text).toBe('Hallo')

    // Switch back to primary — the overlay must fall away (no stale German text).
    useEditorStore.getState().setActiveLocale('en')
    const primary = selectActiveCanvasPage(useEditorStore.getState())
    expect(primary!.nodes['text-1'].props.text).toBe('Hello')
    expect(primary).not.toBe(secondary)
  })

  it('does not overlay when the active document is a Visual Component', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    // Switching to a VC resets activeLocale to null (P2-3), so the canvas page
    // is the VC virtual page — never the localized page.
    useEditorStore.getState().setActiveDocument({ kind: 'visualComponent', vcId: 'vc-1' })
    expect(useEditorStore.getState().activeLocale).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// selectNodeLocaleUntranslated
// ---------------------------------------------------------------------------

describe('selectNodeLocaleUntranslated', () => {
  it('is false in primary mode for every node', () => {
    useEditorStore.getState().loadSite(localizedSite())
    const s = useEditorStore.getState()
    expect(selectNodeLocaleUntranslated(s, 'text-1')).toBe(false)
    expect(selectNodeLocaleUntranslated(s, 'btn-1')).toBe(false)
  })

  it('marks a translatable node with no override as untranslated', () => {
    loadDe()
    const s = useEditorStore.getState()
    expect(selectNodeLocaleUntranslated(s, 'text-1')).toBe(true)
    expect(selectNodeLocaleUntranslated(s, 'btn-1')).toBe(true)
  })

  it('does not mark a node without translatable props', () => {
    loadDe()
    // base.container carries no translatable copy → never marked.
    expect(selectNodeLocaleUntranslated(useEditorStore.getState(), 'box-1')).toBe(false)
  })

  it('clears the mark once the node gains an override', () => {
    loadDe()
    expect(selectNodeLocaleUntranslated(useEditorStore.getState(), 'text-1')).toBe(true)
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(selectNodeLocaleUntranslated(useEditorStore.getState(), 'text-1')).toBe(false)
    // A sibling that was NOT translated stays marked.
    expect(selectNodeLocaleUntranslated(useEditorStore.getState(), 'btn-1')).toBe(true)
  })

  it('is false for an unknown node id', () => {
    loadDe()
    expect(selectNodeLocaleUntranslated(useEditorStore.getState(), 'nope')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// selectNodeHasLocaleOverride — drives the "Reset translation override" item
// ---------------------------------------------------------------------------

describe('selectNodeHasLocaleOverride', () => {
  it('is false in primary mode even when an override exists', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    useEditorStore.getState().setActiveLocale('en')
    expect(selectNodeHasLocaleOverride(useEditorStore.getState(), 'text-1')).toBe(false)
  })

  it('is false for a node without an override in secondary mode', () => {
    loadDe()
    expect(selectNodeHasLocaleOverride(useEditorStore.getState(), 'text-1')).toBe(false)
  })

  it('is true once the node gains an override', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(selectNodeHasLocaleOverride(useEditorStore.getState(), 'text-1')).toBe(true)
    // A sibling that was never translated has no override.
    expect(selectNodeHasLocaleOverride(useEditorStore.getState(), 'btn-1')).toBe(false)
  })

  it('reverts to false after resetNodeLocaleOverride prunes the entry', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(selectNodeHasLocaleOverride(useEditorStore.getState(), 'text-1')).toBe(true)
    useEditorStore.getState().resetNodeLocaleOverride('text-1')
    expect(selectNodeHasLocaleOverride(useEditorStore.getState(), 'text-1')).toBe(false)
    // The override is gone, so the node reads its primary copy again.
    expect(page().localizations?.de?.tree?.['text-1']).toBeUndefined()
  })

  it('is false for an unknown node id', () => {
    loadDe()
    expect(selectNodeHasLocaleOverride(useEditorStore.getState(), 'nope')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Inline-edit end-to-end in secondary locale
// ---------------------------------------------------------------------------

describe('inline text editing in secondary locale', () => {
  it('seeds from the EXISTING override, not the primary copy (no translation loss)', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    const bpId = useEditorStore.getState().site!.breakpoints[0].id

    useEditorStore.getState().startInlineEdit('text-1', bpId)
    // The contentEditable is seeded from initialValue — it must be the
    // translated copy the canvas shows, never the primary text (which would
    // then be committed back as the override, destroying the translation).
    expect(useEditorStore.getState().activeInlineEdit?.initialValue).toBe('Hallo')

    // Committing an edit updates the override; primary props stay untouched.
    useEditorStore.getState().applyInlineEditValue('Hallo!')
    useEditorStore.getState().endInlineEdit()
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo!')
    expect(page().nodes['text-1'].props.text).toBe('Hello')
  })

  it('re-committing the unchanged override value never marks the session committed', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    // A separate edit whose history entry cancel() must NOT swallow.
    useEditorStore.getState().updateNodeProps('btn-1', { label: 'Klick' })
    const bpId = useEditorStore.getState().site!.breakpoints[0].id

    useEditorStore.getState().startInlineEdit('text-1', bpId)
    // Value equals the override (though it differs from primary 'Hello') —
    // the write no-ops, so committed must stay false and cancel must not
    // undo() the button edit above.
    useEditorStore.getState().applyInlineEditValue('Hallo')
    expect(useEditorStore.getState().activeInlineEdit?.committed).toBe(false)
    useEditorStore.getState().cancelInlineEdit()
    expect(page().localizations?.de?.tree?.['btn-1']?.label).toBe('Klick')
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo')
  })

  it('seeds from primary in primary mode (unchanged behaviour)', () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    useEditorStore.getState().setActiveLocale('en')
    const bpId = useEditorStore.getState().site!.breakpoints[0].id
    useEditorStore.getState().startInlineEdit('text-1', bpId)
    expect(useEditorStore.getState().activeInlineEdit?.initialValue).toBe('Hello')
  })

  it('lands the override, shows it in the overlay, and clears untranslated', () => {
    loadDe()
    const bpId = useEditorStore.getState().site!.breakpoints[0].id

    useEditorStore.getState().startInlineEdit('text-1', bpId)
    useEditorStore.getState().applyInlineEditValue('Hallo Welt')
    useEditorStore.getState().endInlineEdit()

    // Override landed; primary props untouched.
    expect(page().localizations?.de?.tree?.['text-1']?.text).toBe('Hallo Welt')
    expect(page().nodes['text-1'].props.text).toBe('Hello')

    // The overlaid canvas page now shows the translated text.
    const canvas = selectActiveCanvasPage(useEditorStore.getState())
    expect(canvas!.nodes['text-1'].props.text).toBe('Hallo Welt')

    // And the node no longer counts as untranslated.
    expect(selectNodeLocaleUntranslated(useEditorStore.getState(), 'text-1')).toBe(false)
  })
})
