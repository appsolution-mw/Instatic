/**
 * LanguagesSection — multi-language configuration (localization phase 1).
 *
 * Reads/writes `site.settings.localization` through `useSiteSettingsController`,
 * the same uniform site-settings source `GeneralSection` / `PublishingSection`
 * use (editor draft on the Site editor, standalone persisted document
 * everywhere else).
 *
 * `settings.localization` is absent on a fresh site — the site is implicitly
 * single-language at `getDefaultLocaleCode(settings)` ('en' unless overridden).
 * The first "Add language" call seeds `localization` from that implicit
 * default (so the existing default locale becomes an explicit, editable row)
 * plus the newly added locale. Every subsequent write patches the existing
 * `locales` array immutably and always goes through
 * `updateSiteSettings({ localization: next })` — there is no per-field save,
 * every row control commits directly (Switch/Select on change, text inputs
 * on blur, matching the rest of the Settings modal's onBlur-commit pattern).
 */
import { useState } from 'react'
import { useSiteSettingsController } from '../useSiteSettingsController'
import { getDefaultLocaleCode } from '@core/page-tree'
import type { LocaleConfig, LocalizationSettings } from '@core/page-tree'
import { Input } from '@ui/components/Input'
import { Button } from '@ui/components/Button'
import { Switch } from '@ui/components/Switch'
import { Select } from '@ui/components/Select'
import { SkeletonBlock } from '@ui/components/Skeleton'
import { TrashSolidIcon } from 'pixel-art-icons/icons/trash-solid'
import s from '../SettingsModal.module.css'

const FALLBACK_OPTIONS = [
  { value: 'primary', label: 'Show primary content' },
  { value: 'hide', label: 'Hide untranslated pages' },
]

export function LanguagesSection() {
  const { site, error, updateSiteSettings } = useSiteSettingsController()

  if (error) {
    return <p className={s.sectionDescription} role="alert">{error}</p>
  }

  if (!site) {
    return <SkeletonBlock minHeight={200} ariaLabel="Loading site settings" />
  }

  const { settings } = site
  const localization = settings.localization
  const defaultCode = getDefaultLocaleCode(settings)
  const locales = localization?.locales ?? []

  function writeLocalization(next: LocalizationSettings) {
    updateSiteSettings({ localization: next })
  }

  /**
   * Seed the implicit single-language default into an explicit config the
   * first time locales are edited. An existing `localization` with an empty
   * `locales` array (e.g. every locale row was removed) is just as implicit
   * as no config at all, so it re-seeds too.
   */
  function currentOrSeededBase(): LocalizationSettings {
    if (localization && localization.locales.length > 0) return localization
    return {
      defaultLocale: defaultCode,
      locales: [{ code: defaultCode, label: defaultCode, published: true, fallback: 'primary' }],
    }
  }

  function handleAddLocale(code: string, label: string): string | null {
    const trimmedCode = code.trim()
    if (!trimmedCode) return 'Locale code is required.'
    const base = currentOrSeededBase()
    if (base.locales.some((l) => l.code === trimmedCode)) {
      return `"${trimmedCode}" is already configured.`
    }
    writeLocalization({
      ...base,
      locales: [
        ...base.locales,
        { code: trimmedCode, label: label.trim() || trimmedCode, published: false, fallback: 'primary' },
      ],
    })
    return null
  }

  function updateLocale(code: string, patch: Partial<LocaleConfig>) {
    if (!localization) return
    writeLocalization({
      ...localization,
      locales: localization.locales.map((l) => (l.code === code ? { ...l, ...patch } : l)),
    })
  }

  function removeLocale(code: string) {
    if (!localization) return
    writeLocalization({
      ...localization,
      locales: localization.locales.filter((l) => l.code !== code),
    })
  }

  return (
    <div>
      <p className={s.sectionDescription}>
        Configure the languages this site publishes in. The default locale is served at the
        site root; secondary locales are served under a path prefix or a dedicated domain.
      </p>

      <section aria-labelledby="lang-locales-heading" className={s.sectionBlock}>
        <h4 id="lang-locales-heading" className={s.subHeading}>
          Locales
        </h4>

        {locales.length === 0 ? (
          <p className={s.preferenceCategoryDesc}>
            No additional locales configured yet — this site publishes single-language content at
            "{defaultCode}". Add a language below to enable localization.
          </p>
        ) : (
          <div className={s.cardGroup}>
            {locales.map((locale) => (
              <LocaleRow
                key={locale.code}
                locale={locale}
                isDefault={locale.code === (localization?.defaultLocale ?? defaultCode)}
                onUpdate={(patch) => updateLocale(locale.code, patch)}
                onRemove={() => removeLocale(locale.code)}
              />
            ))}
          </div>
        )}
      </section>

      <AddLocaleRow onAdd={handleAddLocale} />
    </div>
  )
}

// ─── LocaleRow ──────────────────────────────────────────────────────────────

interface LocaleRowProps {
  locale: LocaleConfig
  isDefault: boolean
  onUpdate: (patch: Partial<LocaleConfig>) => void
  onRemove: () => void
}

function LocaleRow({ locale, isDefault, onUpdate, onRemove }: LocaleRowProps) {
  const publishedId = `lang-published-${locale.code}`
  const fallbackId = `lang-fallback-${locale.code}`
  const pathId = `lang-path-${locale.code}`
  const domainId = `lang-domain-${locale.code}`

  return (
    <div className={s.localeRow}>
      <div className={s.localeRowHeader}>
        <span className={s.localeRowTitle}>
          {locale.label}
          <span className={s.localeCode}>{locale.code}</span>
          {isDefault && <span className={s.defaultBadge}>Default</span>}
        </span>
        {!isDefault && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onRemove}
            aria-label={`Remove ${locale.label} (${locale.code})`}
          >
            <TrashSolidIcon size={14} />
          </Button>
        )}
      </div>

      <div className={s.localeRowFields}>
        <div className={s.localeField}>
          <label htmlFor={publishedId} className={s.label}>
            Published
          </label>
          <Switch
            id={publishedId}
            checked={isDefault || locale.published}
            disabled={isDefault}
            onCheckedChange={(value) => onUpdate({ published: value })}
          />
          {isDefault && (
            <p className={s.fieldHint}>Always published at the site root.</p>
          )}
        </div>

        <div className={s.localeField}>
          <label htmlFor={fallbackId} className={s.label}>
            Fallback
          </label>
          <Select
            id={fallbackId}
            fieldSize="sm"
            value={locale.fallback}
            options={FALLBACK_OPTIONS}
            onChange={(e) => onUpdate({ fallback: e.target.value as LocaleConfig['fallback'] })}
            aria-label={`Fallback behavior for ${locale.label}`}
          />
        </div>

        <div className={s.localeField}>
          <label htmlFor={pathId} className={s.label}>
            Path prefix
          </label>
          <Input
            id={pathId}
            type="text"
            defaultValue={locale.pathPrefix ?? ''}
            placeholder={isDefault ? '/' : locale.code}
            disabled={isDefault}
            onBlur={(e) => onUpdate({ pathPrefix: e.target.value.trim() || undefined })}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
        </div>

        <div className={s.localeField}>
          <label htmlFor={domainId} className={s.label}>
            Domain
          </label>
          <Input
            id={domainId}
            type="text"
            defaultValue={locale.domain ?? ''}
            placeholder="example.com"
            onBlur={(e) => onUpdate({ domain: e.target.value.trim() || undefined })}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          <p className={s.fieldHint}>
            Optional — served on this domain instead of the path prefix. Activates with domain
            routing.
          </p>
        </div>
      </div>
    </div>
  )
}

// ─── AddLocaleRow ───────────────────────────────────────────────────────────

interface AddLocaleRowProps {
  /** Returns an error message to show inline, or null on success. */
  onAdd: (code: string, label: string) => string | null
}

function AddLocaleRow({ onAdd }: AddLocaleRowProps) {
  const [code, setCode] = useState('')
  const [label, setLabel] = useState('')
  const [error, setError] = useState<string | null>(null)

  function handleAdd() {
    const result = onAdd(code, label)
    if (result) {
      setError(result)
      return
    }
    setCode('')
    setLabel('')
    setError(null)
  }

  return (
    <section aria-labelledby="lang-add-heading" className={s.sectionBlock}>
      <h4 id="lang-add-heading" className={s.subHeading}>
        Add language
      </h4>
      <div className={s.addLocaleRow}>
        <Input
          type="text"
          value={code}
          placeholder="Code (e.g. de)"
          aria-label="New locale code"
          invalid={!!error}
          onChange={(e) => {
            setCode(e.target.value)
            if (error) setError(null)
          }}
          onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
        />
        <Input
          type="text"
          value={label}
          placeholder="Label (e.g. Deutsch)"
          aria-label="New locale label"
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
        />
        <Button variant="secondary" size="sm" onClick={handleAdd}>
          Add
        </Button>
      </div>
      {error && (
        <p role="alert" className={s.localeError}>
          {error}
        </p>
      )}
    </section>
  )
}
