/**
 * Settings Sections — Accessibility & Interaction Tests
 *
 * Covers the sections that live in the Settings modal after the Pages,
 * Viewports, and Conditions sections were moved to their dedicated controls
 * (site explorer / canvas context selector). General, Languages, Shortcuts,
 * Publishing, and Preferences remain — the catalog-driven Preferences and
 * Publishing sections carry the interactive surface worth asserting here.
 *
 * Uses @testing-library/react + happy-dom (GlobalWindow preloaded via setup.ts).
 */

import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { PreferencesSection } from '@admin/modals/Settings/sections/PreferencesSection'
import { PublishingSection } from '@admin/modals/Settings/sections/PublishingSection'
import { LanguagesSection } from '@admin/modals/Settings/sections/LanguagesSection'
import { useEditorStore } from '@site/store/store'
import { makeSite } from '../fixtures'

// ---------------------------------------------------------------------------
// Store reset helpers
// ---------------------------------------------------------------------------

function resetStore() {
  localStorage.clear()
  useEditorStore.setState({
    site: null,
    activePageId: null,
    selectedNodeId: null,
    selectedNodeIds: [],
    hoveredNodeId: null,
    isSettingsOpen: false,
    activeSection: 'general',
    propertiesPanel: { collapsed: false, x: 0, y: 0, width: 280 },
    focusedPanel: 'canvas',
    _historyPast: [],
    _historyFuture: [],
    canUndo: false,
    canRedo: false,
    hasUnsavedChanges: false,
    activeBreakpointId: 'desktop',
  } as Parameters<typeof useEditorStore.setState>[0])
}

beforeEach(resetStore)
afterEach(cleanup)

// ---------------------------------------------------------------------------
// PreferencesSection — catalog-driven rendering
// ---------------------------------------------------------------------------

describe('PreferencesSection — catalog-driven rendering', () => {
  it('auto-renders one switch per boolean catalog entry and excludes retired keys', () => {
    render(<PreferencesSection />)

    // Boolean preferences currently declared in `admin/pages/site/preferences/catalog.ts`:
    //   autoSave, hoverPreview, confirmBeforeDelete,
    //   layersShowIcon, layersShowTag, layersShowClasses,
    //   layersAutoExpandSelected, layersSmoothScroll,
    //   dimInactiveBreakpoints, propertiesSmoothScroll,
    //   propertiesSectionsExpanded,
    //   spotlightTelemetryEnabled  ← Phase 6: opt-in command-usage telemetry
    // Adding/removing a boolean preference is one catalog edit and this
    // assertion updates with it.
    expect(screen.getAllByRole('switch')).toHaveLength(12)
    expect(screen.getByRole('switch', { name: /auto-save/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /preview suggestions on hover/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /confirm before deleting/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /show module icon/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /show html tag/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /show class names/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /auto-expand on selection/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /smooth scroll to selected/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /dim inactive viewports/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /smooth scroll on tab change/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /expand style sections by default/i })).toBeDefined()
    expect(screen.getByRole('switch', { name: /track command usage/i })).toBeDefined()
    expect(screen.queryByRole('switch', { name: /snap to grid/i })).toBeNull()
    expect(screen.queryByRole('switch', { name: /reduce motion/i })).toBeNull()
  })

  it('auto-renders one combobox per select catalog entry', () => {
    render(<PreferencesSection />)
    // Select preferences: autoSaveDelay, theme, density, textScale, defaultBreakpoint
    const selects = screen.getAllByRole('combobox')
    expect(selects.length).toBe(5)
    expect(screen.getByRole('combobox', { name: /auto-save delay/i })).toBeDefined()
    expect(screen.getByRole('combobox', { name: /theme/i })).toBeDefined()
    expect(screen.getByRole('combobox', { name: /ui density/i })).toBeDefined()
    expect(screen.getByRole('combobox', { name: /ui text size/i })).toBeDefined()
    expect(screen.getByRole('combobox', { name: /default viewport/i })).toBeDefined()
  })
})

describe('PublishingSection — framework CSS output preferences', () => {
  it('toggles generated framework utility tree-shaking in site settings', () => {
    const site = makeSite()
    useEditorStore.setState({
      site,
      activePageId: site.pages[0].id,
    } as Parameters<typeof useEditorStore.setState>[0])

    render(<PublishingSection />)

    const toggle = screen.getByRole('switch', {
      name: /tree-shake generated framework utilities/i,
    })
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)

    expect(
      useEditorStore.getState().site!.settings.framework?.preferences
        ?.treeShakeGeneratedFrameworkUtilities,
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// LanguagesSection — bulk translate control render states (P3-6)
// ---------------------------------------------------------------------------

describe('LanguagesSection — bulk translate control', () => {
  const originalFetch = globalThis.fetch

  function seedTwoLocaleSite() {
    const site = makeSite()
    site.settings = {
      ...site.settings,
      localization: {
        defaultLocale: 'en',
        locales: [
          { code: 'en', label: 'English', published: true, fallback: 'primary' },
          { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
        ],
      },
    }
    useEditorStore.setState({
      site,
      activePageId: site.pages[0].id,
    } as Parameters<typeof useEditorStore.setState>[0])
  }

  function baseRun(over: Partial<Record<string, unknown>> = {}) {
    return {
      id: 'run-1',
      locale: 'de',
      mode: 'missing',
      status: 'running',
      total: 10,
      done: 3,
      failed: 0,
      error: null,
      createdByUserId: 'user-1',
      createdAt: '2026-07-18T00:00:00.000Z',
      updatedAt: '2026-07-18T00:00:01.000Z',
      finishedAt: null,
      ...over,
    }
  }

  /** Every GET .../translate/runs?locale=de resolves with `latest`; every other route 404s. */
  function mockLatestRun(latest: unknown) {
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/translate/runs') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ latest, recent: latest ? [latest] : [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: 'unexpected route in test' }), { status: 404 })
    }) as typeof fetch
  }

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
  })

  it('idle: no prior run — offers the mode select and start button, no progress/summary line', async () => {
    seedTwoLocaleSite()
    mockLatestRun(null)
    render(<LanguagesSection />)

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
    const button = await screen.findByRole('button', { name: /translate all content/i })
    expect(button).toBeDefined()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('alert', { name: /translation failed/i })).toBeNull()
  })

  it('running: shows live done/total + failed count and a cancel button', async () => {
    seedTwoLocaleSite()
    mockLatestRun(baseRun({ done: 3, total: 10, failed: 1 }))
    render(<LanguagesSection />)

    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/3 of 10 translated, 1 failed/i))
    expect(screen.getByRole('button', { name: /cancel/i })).toBeDefined()
    // The mode select is disabled while a run is in flight.
    expect((screen.getByRole('combobox', { name: /translation mode for deutsch/i }) as HTMLSelectElement).disabled).toBe(true)
  })

  it('completed: shows the last-run summary line with translated count', async () => {
    seedTwoLocaleSite()
    mockLatestRun(baseRun({ status: 'completed', done: 8, total: 8, failed: 0, finishedAt: '2026-07-18T00:05:00.000Z' }))
    render(<LanguagesSection />)

    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/completed.*8 translated/i))
    expect(screen.getByRole('button', { name: /translate all content/i })).toBeDefined()
  })

  it('failed: shows the error inline as an alert (carries the not-configured hint verbatim)', async () => {
    seedTwoLocaleSite()
    mockLatestRun(
      baseRun({
        status: 'failed',
        done: 0,
        total: 5,
        failed: 5,
        error: 'No AI provider is configured for content. Configure one in Settings → AI.',
      }),
    )
    render(<LanguagesSection />)

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toMatch(/no ai provider is configured/i),
    )
  })

  it('start: clicking "Translate all content" posts a run and switches to the running view', async () => {
    seedTwoLocaleSite()
    let postedBody: unknown
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/translate/runs') && init?.method === 'POST' && !url.includes('/cancel')) {
        postedBody = init.body ? JSON.parse(init.body as string) : null
        return new Response(JSON.stringify(baseRun({ done: 0, total: 4, failed: 0 })), { status: 201 })
      }
      if (url.includes('/translate/runs') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ latest: null, recent: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: 'unexpected route in test' }), { status: 404 })
    }) as typeof fetch

    render(<LanguagesSection />)
    const button = await screen.findByRole('button', { name: /translate all content/i })
    fireEvent.click(button)

    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/0 of 4 translated/i))
    expect(postedBody).toEqual({ locale: 'de', mode: 'missing' })
  })
})

// ---------------------------------------------------------------------------
// LanguagesSection — domain validation (P4-6)
// ---------------------------------------------------------------------------

describe('LanguagesSection — domain validation', () => {
  const originalFetch = globalThis.fetch

  /** Every GET .../translate/runs?locale= resolves with no prior run; every other route 404s. */
  function stubBulkTranslateFetch() {
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/translate/runs') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ latest: null, recent: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: 'unexpected route in test' }), { status: 404 })
    }) as typeof fetch
  }

  function seedSite(over: { siteUrl?: string; locales: Array<Record<string, unknown>> }) {
    const site = makeSite()
    site.settings = {
      ...site.settings,
      ...(over.siteUrl ? { siteUrl: over.siteUrl } : {}),
      localization: {
        defaultLocale: 'en',
        locales: over.locales as never,
      },
    }
    useEditorStore.setState({
      site,
      activePageId: site.pages[0].id,
    } as Parameters<typeof useEditorStore.setState>[0])
    return site
  }

  function currentLocales() {
    return useEditorStore.getState().site!.settings.localization!.locales
  }

  function domainInput(code: string): HTMLInputElement {
    const el = document.getElementById(`lang-domain-${code}`)
    if (!el) throw new Error(`no domain input for locale "${code}"`)
    return el as HTMLInputElement
  }

  beforeEach(stubBulkTranslateFetch)
  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
  })

  it('valid hostname commits lowercased', async () => {
    seedSite({
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', published: true, fallback: 'primary' },
      ],
    })
    render(<LanguagesSection />)

    const input = domainInput('fr')
    fireEvent.change(input, { target: { value: 'Example.COM' } })
    fireEvent.blur(input)

    expect(screen.queryByRole('alert')).toBeNull()
    expect(currentLocales().find((l) => l.code === 'fr')?.domain).toBe('example.com')
  })

  it('a value carrying a scheme is rejected with a bare-hostname hint and not persisted', async () => {
    seedSite({
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', published: true, fallback: 'primary' },
      ],
    })
    render(<LanguagesSection />)

    const input = domainInput('fr')
    fireEvent.change(input, { target: { value: 'http://example.com' } })
    fireEvent.blur(input)

    expect(screen.getByRole('alert').textContent).toMatch(/bare hostname/i)
    expect(currentLocales().find((l) => l.code === 'fr')?.domain).toBeUndefined()
  })

  it('a port is rejected as an invalid hostname and not persisted', async () => {
    seedSite({
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', published: true, fallback: 'primary' },
      ],
    })
    render(<LanguagesSection />)

    const input = domainInput('fr')
    fireEvent.change(input, { target: { value: 'example.com:8080' } })
    fireEvent.blur(input)

    expect(screen.getByRole('alert').textContent).toMatch(/valid hostname/i)
    expect(currentLocales().find((l) => l.code === 'fr')?.domain).toBeUndefined()
  })

  it('a path/slash is rejected as an invalid hostname and not persisted', async () => {
    seedSite({
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', published: true, fallback: 'primary' },
      ],
    })
    render(<LanguagesSection />)

    const input = domainInput('fr')
    fireEvent.change(input, { target: { value: 'example.com/fr' } })
    fireEvent.blur(input)

    expect(screen.getByRole('alert').textContent).toMatch(/valid hostname/i)
    expect(currentLocales().find((l) => l.code === 'fr')?.domain).toBeUndefined()
  })

  it('a domain already used by another locale is rejected and not persisted', async () => {
    seedSite({
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', published: true, fallback: 'primary', domain: 'exemple.fr' },
        { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
      ],
    })
    render(<LanguagesSection />)

    const input = domainInput('de')
    fireEvent.change(input, { target: { value: 'exemple.fr' } })
    fireEvent.blur(input)

    expect(screen.getByRole('alert').textContent).toMatch(/already used by another locale/i)
    expect(currentLocales().find((l) => l.code === 'de')?.domain).toBeUndefined()
  })

  it('a domain equal to the siteUrl host is rejected (the default locale already lives there)', async () => {
    seedSite({
      siteUrl: 'https://mainsite.com',
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', published: true, fallback: 'primary' },
      ],
    })
    render(<LanguagesSection />)

    const input = domainInput('fr')
    fireEvent.change(input, { target: { value: 'mainsite.com' } })
    fireEvent.blur(input)

    expect(screen.getByRole('alert').textContent).toMatch(/main site's domain/i)
    expect(currentLocales().find((l) => l.code === 'fr')?.domain).toBeUndefined()
  })

  it('the default locale row disables the domain input', async () => {
    seedSite({
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', published: true, fallback: 'primary' },
      ],
    })
    render(<LanguagesSection />)

    expect(domainInput('en').disabled).toBe(true)
    expect(domainInput('fr').disabled).toBe(false)
  })
})
