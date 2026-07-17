import { afterEach, describe, expect, it } from 'bun:test'
import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LocalizePageDialog, type LocalizePagePayload } from '@admin/shared/dialogs/LocalizePageDialog/LocalizePageDialog'
import type { Page } from '@core/page-tree'

afterEach(cleanup)

const page = (id: string, slug: string, deSlug?: string): Page => ({
  id, slug, title: `Title ${id}`, rootNodeId: 'body', nodes: {},
  ...(deSlug !== undefined ? { localizations: { de: { slug: deSlug } } } : {}),
} as unknown as Page)

function submit() {
  fireEvent.submit(document.getElementById('localize-page-form') as HTMLFormElement)
}

function renderDialog(target: Page, pages: Page[], onSave: (p: LocalizePagePayload) => void) {
  render(
    <LocalizePageDialog
      page={target}
      pages={pages}
      localeCode="de"
      localeLabel="Deutsch"
      onCancel={() => {}}
      onSave={onSave}
    />,
  )
}

describe('LocalizePageDialog', () => {
  it('labels the slug field with the locale and disables the primary title', () => {
    renderDialog(page('a', 'about'), [page('a', 'about')], () => {})
    expect(screen.getByText('Deutsch slug')).toBeTruthy()
    const title = screen.getByDisplayValue('Title a') as HTMLInputElement
    expect(title.disabled).toBe(true)
  })

  it('seeds the slug from the existing override and previews the primary as placeholder', () => {
    renderDialog(page('a', 'about', 'ueber-uns'), [page('a', 'about', 'ueber-uns')], () => {})
    const slug = screen.getByDisplayValue('ueber-uns') as HTMLInputElement
    expect(slug.placeholder).toBe('about')
  })

  it('saves an empty slug (inherit) with no validation error', () => {
    let saved: LocalizePagePayload | null = null
    renderDialog(page('a', 'about'), [page('a', 'about')], (p) => { saved = p })
    expect(screen.queryByRole('alert')).toBeNull()
    submit()
    expect(saved).not.toBeNull()
    expect(saved!.slug).toBe('')
  })

  it('flags a per-locale duplicate slug inline and blocks save', () => {
    const target = page('a', 'about')
    const pages = [target, page('b', 'kontakt')]
    let saved: LocalizePagePayload | null = null
    renderDialog(target, pages, (p) => { saved = p })

    const slug = screen.getByPlaceholderText('about') as HTMLInputElement
    fireEvent.change(slug, { target: { value: 'kontakt' } })

    expect(screen.getByRole('alert')).toBeTruthy()
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    submit()
    expect(saved).toBeNull()
  })

  it('saves normalized slug + trimmed SEO fields', () => {
    let saved: LocalizePagePayload | null = null
    renderDialog(page('a', 'about'), [page('a', 'about')], (p) => { saved = p })

    fireEvent.change(screen.getByPlaceholderText('about'), { target: { value: 'Our Company' } })
    fireEvent.change(screen.getByLabelText('Meta title'), { target: { value: '  Titel  ' } })
    fireEvent.change(screen.getByLabelText('Meta description'), { target: { value: 'Beschreibung' } })

    submit()
    expect(saved).toEqual({ slug: 'our-company', seoTitle: 'Titel', seoDescription: 'Beschreibung' })
  })
})

describe('LocalizePageDialog — Translate action (P3-4)', () => {
  it('hides the Translate button when no translateAction is given', () => {
    render(
      <LocalizePageDialog
        page={page('a', 'about')}
        pages={[page('a', 'about')]}
        localeCode="de"
        localeLabel="Deutsch"
        onCancel={() => {}}
        onSave={() => {}}
      />,
    )
    expect(screen.queryByRole('button', { name: /Translate/ })).toBeNull()
  })

  it('renders a status-aware label and calls onTranslate on click', () => {
    let translateCalls = 0
    render(
      <LocalizePageDialog
        page={page('a', 'about')}
        pages={[page('a', 'about')]}
        localeCode="de"
        localeLabel="Deutsch"
        onCancel={() => {}}
        onSave={() => {}}
        translateAction={{ label: 'Re-translate', mode: 'all' }}
        onTranslate={() => { translateCalls += 1 }}
      />,
    )
    const button = screen.getByRole('button', { name: 'Re-translate to Deutsch' })
    fireEvent.click(button)
    expect(translateCalls).toBe(1)
  })

  it('disables the Translate button while translating', () => {
    render(
      <LocalizePageDialog
        page={page('a', 'about')}
        pages={[page('a', 'about')]}
        localeCode="de"
        localeLabel="Deutsch"
        onCancel={() => {}}
        onSave={() => {}}
        translateAction={{ label: 'Translate', mode: 'missing' }}
        translating
        onTranslate={() => {}}
      />,
    )
    const button = screen.getByRole('button', { name: 'Translate to Deutsch' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
  })
})
