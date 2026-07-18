/**
 * ContentDocumentCanvas — translate-busy editor lock (P3-7 review fix).
 *
 * While a "Translate entry" request is in flight the title field and the
 * Tiptap body editor must be non-editable: the landing patch triggers a
 * `setContent` re-sync that would silently discard any in-progress typing
 * (ProseMirror doc + caret). Both surfaces derive from the same
 * `editorEnabled` gate, and this pins the gate's `translateBusy` input.
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { cleanup, render, screen } from '@testing-library/react'
import { buildPostTypeDefaultFields } from '@core/data/fields'
import type { DataRow, DataTable } from '@core/data/schemas'
import { ContentDocumentCanvas } from './ContentDocumentCanvas'

afterEach(cleanup)

function fakeCollection(): DataTable {
  return {
    id: 'tbl_posts',
    name: 'Posts',
    slug: 'posts',
    kind: 'postType',
    singularLabel: 'Post',
    pluralLabel: 'Posts',
    routeBase: '/blog',
    primaryFieldId: 'title',
    fields: buildPostTypeDefaultFields(),
    system: true,
    createdByUserId: null,
    updatedByUserId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function fakeEntry(): DataRow {
  return {
    id: 'row_1',
    tableId: 'tbl_posts',
    cells: { title: 'Hello', slug: 'hello', body: '# Hello' },
    slug: 'hello',
    status: 'draft',
    authorUserId: null,
    createdByUserId: null,
    updatedByUserId: null,
    publishedByUserId: null,
    author: null,
    createdBy: null,
    updatedBy: null,
    publishedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    publishedAt: null,
    scheduledPublishAt: null,
    deletedAt: null,
  }
}

async function renderCanvas(overrides: Partial<Parameters<typeof ContentDocumentCanvas>[0]> = {}) {
  render(
    <ContentDocumentCanvas
      selectedEntry={fakeEntry()}
      selectedCollection={fakeCollection()}
      loading={false}
      title="Hello"
      body="# Hello"
      notchActions={[]}
      canEditEntry
      canCreateEntry
      focusTitleSignal={0}
      focusBodySignal={0}
      contentMode="write"
      onContentModeChange={mock(() => {})}
      onTitleChange={mock(() => {})}
      onTitleEnter={mock(() => {})}
      onBodyChange={mock(() => {})}
      onPickMedia={mock(() => {})}
      onInsertDataToken={mock(() => {})}
      onCreateEntry={mock(() => {})}
      {...overrides}
    />,
  )
  // The Tiptap body editor is a lazy chunk — wait for it to mount.
  return await screen.findByTestId('content-body-editor')
}

describe('ContentDocumentCanvas translate-busy lock', () => {
  it('title and body are editable when no translation is in flight', async () => {
    const bodyEditor = await renderCanvas()

    expect((screen.getByLabelText('Title') as HTMLTextAreaElement).disabled).toBe(false)
    expect(bodyEditor.getAttribute('contenteditable')).toBe('true')
  })

  it('locks the title field and body editor while translateBusy', async () => {
    const bodyEditor = await renderCanvas({ translateBusy: true })

    expect((screen.getByLabelText('Title') as HTMLTextAreaElement).disabled).toBe(true)
    expect(bodyEditor.getAttribute('contenteditable')).toBe('false')
  })
})
