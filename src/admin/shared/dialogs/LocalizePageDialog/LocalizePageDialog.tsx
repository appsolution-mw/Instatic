/**
 * LocalizePageDialog — per-locale page URL + SEO editing.
 *
 * Opened from the site explorer's page context menu ONLY while a secondary
 * locale is active (P2-6). It edits the page's `localizations[locale]` overlay:
 *
 *   - Slug: the LOCALIZED slug override. Empty = inherit the primary slug
 *     (placeholder previews it). Charset + per-locale duplicate validation is
 *     field-local (inline `role="alert"`), matching the primary rename flow's
 *     normalization so the preview never diverges from what gets stored.
 *   - SEO: per-locale meta title + description. Empty clears the override.
 *
 * The page TITLE stays primary-only this phase, shown disabled for context so a
 * secondary-mode save can never silently rewrite the primary title.
 *
 * Presentational: the store actions (`updateLocaleSlug` / `updateLocaleSeo`,
 * both gated on the active secondary locale) are wired by the caller through
 * `onSave`. The Translate action (P3-4) is presentational too — the caller
 * resolves the status-derived label/mode via `translatePageActionFor` and
 * wires `onTranslate`; omit `translateAction` to hide the button entirely.
 */

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { Page } from '@core/page-tree'
import {
  localizedPageSlugDuplicateError,
  normalizePageSlug,
  pageSlugError,
} from '@core/page-tree'
import type { TranslatePageActionLabel } from '@site/hooks/useTranslatePageAction'
import { Button } from '@ui/components/Button'
import { Dialog } from '@ui/components/Dialog'
import { Input, Textarea } from '@ui/components/Input'
import { LoaderIcon } from 'pixel-art-icons/icons/loader'
import { SparklesSolidIcon } from 'pixel-art-icons/icons/sparkles-solid'
import dialogStyles from '../SiteCreateDialog/SiteCreateDialog.module.css'
import styles from './LocalizePageDialog.module.css'

export interface LocalizePagePayload {
  /** Normalized localized slug; empty string clears the override (inherit). */
  slug: string
  /** SEO meta title override; empty string clears it. */
  seoTitle: string
  /** SEO meta description override; empty string clears it. */
  seoDescription: string
}

interface LocalizePageDialogProps {
  page: Page
  pages: Page[]
  localeCode: string
  localeLabel: string
  onCancel: () => void
  onSave: (payload: LocalizePagePayload) => void
  /** Omitted/`null` hides the Translate button (e.g. no page/locale to derive a status from). */
  translateAction?: TranslatePageActionLabel | null
  translating?: boolean
  onTranslate?: () => void
}

const FORM_ID = 'localize-page-form'

export function LocalizePageDialog({
  page,
  pages,
  localeCode,
  localeLabel,
  onCancel,
  onSave,
  translateAction = null,
  translating = false,
  onTranslate = () => {},
}: LocalizePageDialogProps) {
  const override = page.localizations?.[localeCode]
  const [slug, setSlug] = useState(override?.slug ?? '')
  const [seoTitle, setSeoTitle] = useState(override?.seo?.title ?? '')
  const [seoDescription, setSeoDescription] = useState(override?.seo?.description ?? '')

  const slugInputRef = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const slugId = useId()
  const seoTitleId = useId()
  const seoDescriptionId = useId()
  const slugErrorId = useId()

  const normalizedSlug = normalizePageSlug(slug)
  // Empty = inherit the primary slug, so no charset/duplicate check applies.
  const slugValidation = normalizedSlug === ''
    ? null
    : pageSlugError(normalizedSlug)
      || localizedPageSlugDuplicateError(normalizedSlug, pages, page.id, localeCode)

  useEffect(() => {
    requestAnimationFrame(() => slugInputRef.current?.select())
  }, [])

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (slugValidation) return
    onSave({
      slug: normalizedSlug,
      seoTitle: seoTitle.trim(),
      seoDescription: seoDescription.trim(),
    })
  }

  return (
    <Dialog
      open
      onClose={onCancel}
      title={`Localize page — ${localeLabel}`}
      size="sm"
      initialFocusRef={slugInputRef}
      footer={
        <>
          {translateAction && (
            <div className={styles.footerStart}>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={onTranslate}
                disabled={translating}
              >
                {translating
                  ? <LoaderIcon size={14} aria-hidden="true" />
                  : <SparklesSolidIcon size={14} aria-hidden="true" />}
                {translateAction.label} to {localeLabel}
              </Button>
            </div>
          )}
          <Button variant="secondary" size="sm" type="button" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="submit"
            form={FORM_ID}
            disabled={Boolean(slugValidation)}
          >
            Save
          </Button>
        </>
      }
    >
      <form id={FORM_ID} className={dialogStyles.form} onSubmit={handleSubmit}>
        <div className={dialogStyles.field}>
          <label htmlFor={titleId} className={dialogStyles.label}>Title</label>
          <Input id={titleId} fieldSize="sm" value={page.title} disabled readOnly />
          <p className={styles.hint}>Titles stay in the primary language for now.</p>
        </div>

        <div className={dialogStyles.field}>
          <label htmlFor={slugId} className={dialogStyles.label}>{localeLabel} slug</label>
          <Input
            id={slugId}
            ref={slugInputRef}
            fieldSize="sm"
            value={slug}
            placeholder={page.slug}
            onChange={(event) => setSlug(normalizePageSlug(event.target.value))}
            autoComplete="off"
            spellCheck={false}
            invalid={Boolean(slugValidation)}
            aria-describedby={slugValidation ? slugErrorId : undefined}
          />
          {slugValidation
            ? <p id={slugErrorId} role="alert" className={dialogStyles.errorText}>{slugValidation}</p>
            : <p className={styles.hint}>Leave empty to inherit the primary slug “/{page.slug}”.</p>}
        </div>

        <div className={styles.section}>
          <p className={styles.sectionTitle}>SEO</p>
          <div className={dialogStyles.field}>
            <label htmlFor={seoTitleId} className={dialogStyles.label}>Meta title</label>
            <Input
              id={seoTitleId}
              fieldSize="sm"
              value={seoTitle}
              onChange={(event) => setSeoTitle(event.target.value)}
              autoComplete="off"
            />
          </div>
          <div className={dialogStyles.field}>
            <label htmlFor={seoDescriptionId} className={dialogStyles.label}>Meta description</label>
            <Textarea
              id={seoDescriptionId}
              fieldSize="sm"
              value={seoDescription}
              onChange={(event) => setSeoDescription(event.target.value)}
              rows={3}
            />
          </div>
        </div>
      </form>
    </Dialog>
  )
}
