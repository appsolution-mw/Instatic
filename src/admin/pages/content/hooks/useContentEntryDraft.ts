import { useCallback, useLayoutEffect, useState } from 'react'
import {
  publishCmsDataRow,
  saveCmsDataRowDraft,
  updateCmsDataRowStatus,
} from '@core/persistence'
import type { DataField, DataRow, DataRowCells, DataRowStatus, DataTable } from '@core/data/schemas'
import {
  readBodyCell,
  readFeaturedMediaCell,
  readSeoDescriptionCell,
  readSeoTitleCell,
  readSlugCell,
  readTitleCell,
  stripPostTypeBuiltInCells,
} from '@core/data/cells'
import {
  POST_TYPE_FIELD_BODY,
  POST_TYPE_FIELD_TITLE,
} from '@core/data/schemas'
import { isTranslatableDataField } from '@core/data/fields'
import type { LocaleContentOverride, ResolvedLocale, RowLocalizations, TranslationStatus } from '@core/page-tree'
import { resolveSiteLocales, translationStatusForRow } from '@core/page-tree'
import type { SiteSettings } from '@core/page-tree'
import { slugFromTitle } from '@core/utils/slug'
import { getErrorMessage } from '@core/utils/errorMessage'
import {
  applyTranslationPatchToDraft,
  localeCell,
  rowFieldTranslatable,
  setLocaleCell,
  setLocaleSeo,
  setLocaleSlug,
} from './rowLocaleDraft'

export type SaveMessage = 'idle' | 'saving' | 'saved' | 'publishing' | 'published' | 'error'

interface UseContentEntryDraftOptions {
  selectedEntry: DataRow | null
  selectedCollection: DataTable | null
  /** Site settings for locale resolution; `null` while loading (single-locale). */
  siteSettings: SiteSettings | null
  updateSelectedEntry: (entry: DataRow) => void
  setError: (message: string | null) => void
}

/**
 * Local draft state for the currently selected content entry.
 *
 * Body is a plain markdown string — the editor (Tiptap) owns the rich
 * document in memory and projects its markdown form back into this hook
 * on every keystroke via the `setBody` setter. There's no intermediate
 * block-model shape; the editor's `onUpdate` already serialises to
 * markdown.
 *
 * Localization: the hook owns its OWN `activeLocale` (independent of the site
 * editor's canvas locale). When a SECONDARY locale is active, the text-like
 * field getters/setters read and write the row's `localizations[locale]` overlay
 * instead of the primary cells — cell fields + body into `cells`, the row slug
 * into `slug`, SEO into `seo` — with empty-means-inherit semantics (a blank
 * value removes the override key, so the field falls back to primary). Primary
 * state is never touched while a secondary locale is active.
 */
export function useContentEntryDraft({
  selectedEntry,
  selectedCollection,
  siteSettings,
  updateSelectedEntry,
  setError,
}: UseContentEntryDraftOptions) {
  // Primary (default-locale) content — always the source of truth in cells_json.
  const [title, setTitleState] = useState('')
  const [slug, setSlugState] = useState('')
  const [seoTitle, setSeoTitleState] = useState('')
  const [seoDescription, setSeoDescriptionState] = useState('')
  const [featuredMediaId, setFeaturedMediaId] = useState<string | null>(null)
  const [body, setBodyState] = useState('')
  // Values of the collection's CUSTOM (non-built-in) fields, keyed by field
  // id — edited generically in the Content settings panel and saved through
  // the same draft lifecycle as the built-ins above.
  const [customCells, setCustomCells] = useState<DataRowCells>({})
  // Per-locale translation overlay for this row (sparse; primary lives in the
  // fields above). Hydrated from the entry, threaded back on save.
  const [localizations, setLocalizations] = useState<RowLocalizations>({})
  const [saveMessage, setSaveMessage] = useState<SaveMessage>('idle')

  const locales: ResolvedLocale[] = siteSettings ? resolveSiteLocales(siteSettings) : []
  const hasMultipleLocales = locales.length >= 2
  const defaultLocaleCode = locales.find((l) => l.isDefault)?.code ?? locales[0]?.code ?? ''
  const [activeLocale, setActiveLocale] = useState('')
  // The active SECONDARY locale, or null when editing primary (default locale,
  // an unknown code, or a single-locale site). Every locale redirect keys off it.
  const activeMatch = locales.find((l) => l.code === activeLocale)
  const secondaryLocale = activeMatch && !activeMatch.isDefault ? activeLocale : null

  // Exception #1: referenced in the useLayoutEffect dep array below, so it
  // needs a stable identity that react-hooks/exhaustive-deps can see.
  const applySelectedEntry = useCallback((entry: DataRow | null) => {
    setTitleState(entry ? readTitleCell(entry.cells) : '')
    setSlugState(entry ? readSlugCell(entry.cells) : '')
    setSeoTitleState(entry ? readSeoTitleCell(entry.cells) : '')
    setSeoDescriptionState(entry ? readSeoDescriptionCell(entry.cells) : '')
    setFeaturedMediaId(entry ? readFeaturedMediaCell(entry.cells) : null)
    setBodyState(entry ? readBodyCell(entry.cells) : '')
    setCustomCells(entry ? stripPostTypeBuiltInCells(entry.cells) : {})
    setLocalizations(entry?.localizations ? { ...entry.localizations } : {})
    setSaveMessage('idle')
  }, [])

  // The SINGLE derivation of the title/slug values that get persisted — shared
  // by the save payload, the primary-cells snapshot, and the source-hash stamp.
  // A blank slug box derives from the title, exactly like `saveDraft` persists;
  // stamping with the raw editor state instead would bake a hash no later
  // recompute from the stored row could ever reproduce (instantly 'outdated').
  const persistedTitle = (): string => title.trim() || 'Untitled'
  const persistedSlug = (): string => slugFromTitle(slug || persistedTitle())

  // The full primary cell record — the shape saved to cells_json and the surface
  // the translation source hash is computed from.
  function buildPrimaryCells(): DataRowCells {
    return {
      ...(selectedEntry?.cells ?? {}),
      ...customCells,
      title: persistedTitle(),
      slug: persistedSlug(),
      body,
      featuredMedia: featuredMediaId,
      seoTitle: seoTitle.trim(),
      seoDescription: seoDescription.trim(),
    }
  }

  const isTranslatableField = rowFieldTranslatable(selectedCollection)
  function stampCtx() {
    return { primaryCells: buildPrimaryCells(), primarySlug: persistedSlug(), isTranslatableField }
  }
  const isTranslatableCustomField = (field: DataField): boolean => isTranslatableDataField(field)

  // ── Effective (active-locale) values the inputs bind to ────────────────────
  // Secondary locale: the override value, or '' when inherited (the input shows
  // empty and the primary value is offered as a placeholder). Default locale:
  // the primary value verbatim.
  const localeStr = (value: unknown): string => (typeof value === 'string' ? value : '')
  const effectiveTitle = secondaryLocale ? localeStr(localeCell(localizations, secondaryLocale, POST_TYPE_FIELD_TITLE)) : title
  const effectiveSlug = secondaryLocale ? (localizations[secondaryLocale]?.slug ?? '') : slug
  const effectiveSeoTitle = secondaryLocale ? (localizations[secondaryLocale]?.seo?.title ?? '') : seoTitle
  const effectiveSeoDescription = secondaryLocale ? (localizations[secondaryLocale]?.seo?.description ?? '') : seoDescription
  const effectiveBody = secondaryLocale ? localeStr(localeCell(localizations, secondaryLocale, POST_TYPE_FIELD_BODY)) : body
  const effectiveCustomCells: DataRowCells = secondaryLocale
    ? Object.fromEntries(
        Object.keys(customCells).map((fieldId) => {
          const field = selectedCollection?.fields.find((f) => f.id === fieldId)
          const translatable = field ? isTranslatableDataField(field) : false
          // Translatable custom cells show their override (empty when inherited);
          // non-translatable ones show the primary value read-only for context.
          return [fieldId, translatable ? (localeCell(localizations, secondaryLocale, fieldId) ?? '') : customCells[fieldId]]
        }),
      )
    : customCells

  // ── Setters that route by active locale ───────────────────────────────────
  const setTitle = (value: string) => {
    if (secondaryLocale) setLocalizations((l) => setLocaleCell(l, secondaryLocale, POST_TYPE_FIELD_TITLE, value, stampCtx()))
    else setTitleState(value)
  }
  const setSlug = (value: string) => {
    if (secondaryLocale) setLocalizations((l) => setLocaleSlug(l, secondaryLocale, value, stampCtx()))
    else setSlugState(value)
  }
  const setSeoTitle = (value: string) => {
    if (secondaryLocale) setLocalizations((l) => setLocaleSeo(l, secondaryLocale, 'title', value, stampCtx()))
    else setSeoTitleState(value)
  }
  const setSeoDescription = (value: string) => {
    if (secondaryLocale) setLocalizations((l) => setLocaleSeo(l, secondaryLocale, 'description', value, stampCtx()))
    else setSeoDescriptionState(value)
  }
  const setBody = (value: string) => {
    if (secondaryLocale) setLocalizations((l) => setLocaleCell(l, secondaryLocale, POST_TYPE_FIELD_BODY, value, stampCtx()))
    else setBodyState(value)
  }
  const setCustomCell = (fieldId: string, value: unknown) => {
    if (secondaryLocale) {
      const field = selectedCollection?.fields.find((f) => f.id === fieldId)
      // Non-translatable custom fields are disabled in the panel; ignore stray writes.
      if (!field || !isTranslatableDataField(field)) return
      setLocalizations((l) => setLocaleCell(l, secondaryLocale, fieldId, localeStr(value), stampCtx()))
    } else {
      setCustomCells((cells) => ({ ...cells, [fieldId]: value }))
    }
  }

  /**
   * Apply an AI-translation patch (P3-7) into the OPEN draft's localizations
   * overlay for `locale`. Locale-EXPLICIT — mirrors the site editor's
   * `applyLocaleOverridePatch(pageId, locale, patch)` — rather than reading
   * the active locale at apply time: the patch lands asynchronously, and an
   * active-locale apply would mis-route it (or silently drop it) if the
   * editing language changed while the request was in flight. The overlay is
   * keyed per locale, so applying into the REQUESTED locale is correct
   * regardless of what is currently being viewed. Merges via the same rule
   * the field setters above prune through (`applyTranslationPatchToDraft`),
   * so dirty-tracking (`localizationsDirty`) picks it up like any other
   * locale edit and the user saves normally through `handleSaveDraft`.
   */
  const applyTranslationPatch = (locale: string, patch: LocaleContentOverride) => {
    setLocalizations((l) => applyTranslationPatchToDraft(l, locale, patch))
  }

  /* eslint-disable react-hooks/set-state-in-effect, react-hooks/exhaustive-deps */
  useLayoutEffect(() => {
    applySelectedEntry(selectedEntry)
  }, [applySelectedEntry, selectedEntry?.id])
  // Seed / clamp the active locale to a valid code once locales resolve. Keeps
  // the translator's chosen locale across entries; falls back to the default
  // locale if the current code disappears from settings.
  useLayoutEffect(() => {
    if (locales.length === 0) return
    if (!locales.some((l) => l.code === activeLocale)) setActiveLocale(defaultLocaleCode)
  }, [defaultLocaleCode, activeLocale, locales.length])
  /* eslint-enable react-hooks/set-state-in-effect, react-hooks/exhaustive-deps */

  const applyEntryFields = (entry: DataRow) => {
    setTitleState(readTitleCell(entry.cells))
    setSlugState(readSlugCell(entry.cells))
    setSeoTitleState(readSeoTitleCell(entry.cells))
    setSeoDescriptionState(readSeoDescriptionCell(entry.cells))
    setFeaturedMediaId(readFeaturedMediaCell(entry.cells))
    setCustomCells(stripPostTypeBuiltInCells(entry.cells))
    setLocalizations(entry.localizations ? { ...entry.localizations } : {})
  }

  // Cell values are JSON by definition (persisted via cells_json), so a
  // stringify comparison is exact — same approach as useDataRowDraft.
  const localizationsDirty = JSON.stringify(localizations) !== JSON.stringify(selectedEntry?.localizations ?? {})

  // PRIMARY-only dirty check (title/slug/SEO/media/body/custom cells) —
  // deliberately excludes `localizationsDirty`. This backs the "Translate
  // entry" action's guard (P3-7): the translate endpoint reads the row's
  // LAST-SAVED primary cells, so an unsaved primary edit would translate
  // stale copy. Unsaved localization edits are NOT part of that hazard — the
  // translate patch is merged on top of them via `applyTranslationPatch`
  // exactly like any other locale edit, so they don't need to block it.
  const isPrimaryDirty = (() => {
    if (!selectedEntry) return false
    return title !== readTitleCell(selectedEntry.cells) ||
      slug !== readSlugCell(selectedEntry.cells) ||
      seoTitle !== readSeoTitleCell(selectedEntry.cells) ||
      seoDescription !== readSeoDescriptionCell(selectedEntry.cells) ||
      featuredMediaId !== readFeaturedMediaCell(selectedEntry.cells) ||
      body !== readBodyCell(selectedEntry.cells) ||
      JSON.stringify(customCells) !== JSON.stringify(stripPostTypeBuiltInCells(selectedEntry.cells))
  })()

  const isDirty = isPrimaryDirty || localizationsDirty

  // Translation status of the row against the active secondary locale — the
  // row-level twin of `selectPageTranslationStatus`, computed from the
  // PERSISTED entry (mirrors `ContentPage`'s entry-list badge) rather than the
  // live draft, so it reads exactly like the list's own status chip. `null`
  // in primary mode or with no entry selected — the same case that hides the
  // "Translate entry" action.
  const translationStatus: TranslationStatus | null = secondaryLocale && selectedEntry
    ? translationStatusForRow(
        selectedEntry.cells,
        selectedEntry.slug,
        selectedEntry.localizations,
        secondaryLocale,
        isTranslatableField,
      )
    : null

  const saveDraft = async (): Promise<DataRow | null> => {
    if (!selectedEntry) return null
    const row = await saveCmsDataRowDraft(selectedEntry.id, {
      // Same derivation the source-hash stamp uses (`buildPrimaryCells` /
      // `persistedSlug`) — the stamped hash must be reproducible from the
      // persisted row.
      cells: buildPrimaryCells(),
      // Thread the translation overlay only when it changed — omit-means-untouched
      // keeps an ordinary primary save from rewriting the stored map.
      ...(localizationsDirty ? { localizations } : {}),
    })
    updateSelectedEntry(row)
    applyEntryFields(row)
    return row
  }

  const handleSaveDraft = async () => {
    setSaveMessage('saving')
    setError(null)
    try {
      await saveDraft()
      setSaveMessage('saved')
    } catch (err) {
      setSaveMessage('error')
      setError(getErrorMessage(err, 'Could not save draft'))
    }
  }

  const handlePublish = async () => {
    if (!selectedEntry) return
    setSaveMessage('publishing')
    setError(null)
    try {
      const savedRow = await saveDraft()
      if (!savedRow) return
      const publishedRow = await publishCmsDataRow(savedRow.id)
      updateSelectedEntry({
        ...savedRow,
        status: publishedRow.status,
        updatedAt: publishedRow.updatedAt,
        publishedAt: publishedRow.publishedAt,
        deletedAt: publishedRow.deletedAt,
      })
      setSaveMessage('published')
    } catch (err) {
      setSaveMessage('error')
      setError(getErrorMessage(err, 'Could not publish entry'))
    }
  }

  const handleStatusChange = async (nextStatus: DataRowStatus) => {
    if (!selectedEntry || nextStatus === selectedEntry.status) return

    if (nextStatus === 'published') {
      await handlePublish()
      return
    }
    if (nextStatus === 'scheduled') {
      // Scheduling requires a target datetime — the Content workspace
      // surfaces it via the `SchedulePublishDialog`, not through this
      // bare status setter. Reject defensively so a future caller can't
      // slip 'scheduled' through with no time set.
      setError('Use the schedule dialog to set a publish time')
      return
    }

    setSaveMessage('saving')
    setError(null)
    try {
      const savedRow = await saveDraft()
      if (!savedRow) return
      const updatedRow = await updateCmsDataRowStatus(savedRow.id, nextStatus)
      updateSelectedEntry(updatedRow)
      applyEntryFields(updatedRow)
      setSaveMessage('idle')
    } catch (err) {
      setSaveMessage('error')
      setError(getErrorMessage(err, 'Could not update entry status'))
    }
  }

  return {
    // Effective (active-locale) field values the inputs bind to.
    title: effectiveTitle,
    slug: effectiveSlug,
    seoTitle: effectiveSeoTitle,
    seoDescription: effectiveSeoDescription,
    featuredMediaId,
    body: effectiveBody,
    customCells: effectiveCustomCells,
    // Primary values — inherited-field placeholders read from these, and
    // row-level operations (rename / duplicate) snapshot from them so a
    // secondary-locale session never leaks a translation into primary cells.
    primaryTitle: title,
    primarySlug: slug,
    primarySeoTitle: seoTitle,
    primarySeoDescription: seoDescription,
    primaryBody: body,
    primaryCustomCells: customCells,
    // Locale editing surface.
    locales,
    hasMultipleLocales,
    activeLocale,
    setActiveLocale,
    isSecondaryLocale: secondaryLocale !== null,
    isTranslatableCustomField,
    isDirty,
    // "Translate entry" action support (P3-7): status drives the button's
    // label/mode, `isPrimaryDirty` backs its save-first guard, and
    // `applyTranslationPatch` is the one coherent apply point for the
    // returned patch.
    translationStatus,
    isPrimaryDirty,
    applyTranslationPatch,
    saveMessage,
    setTitle,
    setSlug,
    setSeoTitle,
    setSeoDescription,
    setFeaturedMediaId,
    setBody,
    setCustomCell,
    setSaveMessage,
    handleSaveDraft,
    handlePublish,
    handleStatusChange,
    applySelectedEntry,
  }
}
