/**
 * Translation status badges — Site Explorer selector (P2-7).
 *
 * The Site Explorer shows a per-page status chip when a SECONDARY locale is
 * active. `selectPageTranslationStatus` resolves the page's translation state
 * ('missing' | 'current' | 'outdated') under the active secondary locale, or
 * `null` when no badge should render (primary mode, missing page, template
 * page). It reuses the registry-backed translatable-prop predicate and the
 * translatable-surface hash from `@core/page-tree`, and memoizes per page
 * identity so N page rows don't each re-hash their page on every store set.
 *
 * `selectActiveSecondaryLocaleLabel` feeds the badge tooltip / aria-label
 * ("Not translated into Deutsch").
 */
import { describe, it, expect, beforeEach } from 'bun:test'
import {
  useEditorStore,
  selectPageTranslationStatus,
  selectActiveSecondaryLocaleLabel,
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

function localizedSite(): SiteDocument {
  const root = makeNode({ id: 'root', moduleId: 'base.body', children: ['text-1'] })
  const text = makeNode({ id: 'text-1', moduleId: 'base.text', props: { text: 'Hello' } })
  const page = makePage({
    id: 'page-1',
    slug: 'index',
    title: 'Home',
    rootNodeId: 'root',
    nodes: { root, 'text-1': text },
  })
  const template = makePage({
    id: 'tmpl-1',
    slug: 'post',
    title: 'Post Template',
    template: 'posts',
    rootNodeId: 'troot',
    nodes: { troot: makeNode({ id: 'troot', moduleId: 'base.body', children: ['t-text'] }), 't-text': makeNode({ id: 't-text', moduleId: 'base.text', props: { text: 'Body' } }) },
  })
  return makeSite({
    pages: [page, template],
    settings: localizedSettings(),
    visualComponents: [makeVC({ id: 'vc-1', name: 'Card' })],
  })
}

function loadDe(): void {
  useEditorStore.getState().loadSite(localizedSite())
  useEditorStore.getState().setActiveLocale('de')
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

describe('selectPageTranslationStatus', () => {
  it('returns null in primary mode (no secondary locale active)', () => {
    useEditorStore.getState().loadSite(localizedSite())
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'page-1')).toBeNull()
  })

  it('returns null for an unknown page id', () => {
    loadDe()
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'nope')).toBeNull()
  })

  it('returns null for a template page even when a secondary locale is active', () => {
    loadDe()
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'tmpl-1')).toBeNull()
  })

  it("is 'missing' when the page has no override for the active locale", () => {
    loadDe()
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'page-1')).toBe('missing')
  })

  it("is 'current' once a translation override is written", () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'page-1')).toBe('current')
  })

  it("becomes 'outdated' when the primary copy drifts after translating", () => {
    loadDe()
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'page-1')).toBe('current')

    // Edit the PRIMARY copy — the stored sourceHash no longer matches.
    useEditorStore.getState().setActiveLocale('en')
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hello world' })
    useEditorStore.getState().setActiveLocale('de')
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'page-1')).toBe('outdated')
  })

  it('recomputes on page identity change (Mutative copy-on-write invalidation)', () => {
    loadDe()
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'page-1')).toBe('missing')
    // A translating write replaces the page reference; the memo must miss and
    // recompute rather than serve the stale 'missing'.
    useEditorStore.getState().updateNodeProps('text-1', { text: 'Hallo' })
    expect(selectPageTranslationStatus(useEditorStore.getState(), 'page-1')).toBe('current')
  })

  it('returns a stable value across repeated calls on an unchanged page', () => {
    loadDe()
    const a = selectPageTranslationStatus(useEditorStore.getState(), 'page-1')
    const b = selectPageTranslationStatus(useEditorStore.getState(), 'page-1')
    expect(a).toBe(b)
    expect(a).toBe('missing')
  })
})

describe('selectActiveSecondaryLocaleLabel', () => {
  it('is null in primary mode', () => {
    useEditorStore.getState().loadSite(localizedSite())
    expect(selectActiveSecondaryLocaleLabel(useEditorStore.getState())).toBeNull()
  })

  it('is the human label of the active secondary locale', () => {
    loadDe()
    expect(selectActiveSecondaryLocaleLabel(useEditorStore.getState())).toBe('Deutsch')
  })
})
