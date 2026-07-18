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
 *
 * Each non-default (secondary) locale row also renders `BulkTranslateControl`
 * (P3-6): "Translate all content" — starts/cancels a background bulk
 * translation run for that locale (`server/ai/translate/bulkRunner.ts` via
 * `server/handlers/cms/translateRuns.ts`) and shows its live progress or
 * last-run summary. That control's state/polling lives in
 * `useBulkTranslateRun` — see that hook's doc comment for the lifecycle.
 */
import { useState } from 'react'
import { useSiteSettingsController } from '../useSiteSettingsController'
import { useBulkTranslateRun } from './useBulkTranslateRun'
import { getDefaultLocaleCode } from '@core/page-tree'
import type { LocaleConfig, LocalizationSettings } from '@core/page-tree'
import type { TranslateMode, TranslationRun } from '@core/persistence/cmsTranslate'
import { Input } from '@ui/components/Input'
import { Button } from '@ui/components/Button'
import { Switch } from '@ui/components/Switch'
import { Select } from '@ui/components/Select'
import { SkeletonBlock } from '@ui/components/Skeleton'
import { TrashSolidIcon } from 'pixel-art-icons/icons/trash-solid'
import { SparklesSolidIcon } from 'pixel-art-icons/icons/sparkles-solid'
import { LoaderIcon } from 'pixel-art-icons/icons/loader'
import s from '../SettingsModal.module.css'

const FALLBACK_OPTIONS = [
  { value: 'primary', label: 'Show primary content' },
  { value: 'hide', label: 'Hide untranslated pages' },
]

const BULK_MODE_OPTIONS = [
  { value: 'missing', label: 'Missing only' },
  { value: 'all', label: 'Re-translate all' },
]

/** A single URL-safe path segment: letters, digits, hyphen, underscore. No slashes, dots, or whitespace. */
const PATH_SEGMENT_PATTERN = /^[a-z0-9-_]+$/i
/** BCP-47-ish locale code: letters, digits, hyphen (e.g. `de`, `fr-CH`). */
const LOCALE_CODE_PATTERN = /^[a-z0-9-]+$/i
/** A value starting with a URI scheme (`http://`, `https://`, ...). Used to give a targeted hint. */
const SCHEME_PREFIX_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i
/**
 * A bare hostname: one or more dot-separated labels of letters, digits, and
 * hyphens (no leading/trailing hyphen per label), with at least one dot (e.g.
 * "example.com", "shop.example.co.uk"). Rejects a scheme ("http://"),
 * slashes, ports, spaces, and leading/trailing dots. Subdomains are allowed.
 * Punycode/IDN labels (e.g. "xn--...") match this same pattern and are
 * accepted as-is — no separate IDN handling.
 */
const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i

/**
 * The path segment a locale is actually served under: its explicit
 * `pathPrefix` when set, else its `code` (mirrors `resolveSiteLocales`). Used
 * for duplicate detection so two locales can never resolve to the same prefix.
 */
function effectivePrefix(locale: LocaleConfig): string {
  return (locale.pathPrefix?.trim() || locale.code).toLowerCase()
}

/**
 * Hostname parsed from `siteUrl`, lowercased — or null when `siteUrl` is
 * unset or unparseable. This is the host the DEFAULT locale already lives on
 * (server-side counterpart: `parseCanonicalSite` in
 * `server/publish/localeRouting.ts` — kept separate here since admin code
 * must not import server modules).
 */
function mainSiteHost(siteUrl: string | undefined): string | null {
  if (!siteUrl) return null
  try {
    return new URL(siteUrl).hostname.toLowerCase()
  } catch {
    return null
  }
}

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

  /**
   * Validate a locale's proposed `pathPrefix` before it is committed. Empty is
   * valid (the code becomes the effective prefix). A non-empty value must be a
   * single URL-safe segment and must not collide with any OTHER locale's
   * effective prefix. Returns an error message, or null when the value is safe
   * to persist.
   */
  function validatePathPrefix(code: string, rawPrefix: string): string | null {
    const trimmed = rawPrefix.trim()
    if (trimmed === '') return null
    if (!PATH_SEGMENT_PATTERN.test(trimmed)) {
      return 'Use a single URL-safe segment (letters, digits, hyphen, underscore).'
    }
    const candidate = trimmed.toLowerCase()
    const collides = locales.some((l) => l.code !== code && effectivePrefix(l) === candidate)
    if (collides) return `"${trimmed}" is already used by another locale.`
    return null
  }

  /**
   * Validate a locale's proposed `domain` before it is committed. Empty is
   * valid (no domain — the locale serves under its path prefix). A non-empty
   * value must be a bare hostname (see `HOSTNAME_PATTERN`); must not equal
   * the main site's host (parsed from `settings.siteUrl` — that host is
   * where the default locale already lives, per P4-3); and must not collide
   * with any OTHER locale's configured domain. Returns an error message, or
   * null when the value is safe to persist.
   */
  function validateLocaleDomain(code: string, rawDomain: string): string | null {
    const trimmed = rawDomain.trim()
    if (trimmed === '') return null
    if (SCHEME_PREFIX_PATTERN.test(trimmed)) {
      return 'Enter the bare hostname — no "http://" or "https://" prefix.'
    }
    if (!HOSTNAME_PATTERN.test(trimmed)) {
      return 'Enter a valid hostname (letters, digits, hyphens, and dots — no ports, slashes, or spaces).'
    }
    const candidate = trimmed.toLowerCase()
    const mainHost = mainSiteHost(settings.siteUrl)
    if (mainHost && candidate === mainHost) {
      return `"${trimmed}" is the main site's domain — the default locale already lives there.`
    }
    const collides = locales.some((l) => l.code !== code && l.domain?.trim().toLowerCase() === candidate)
    if (collides) return `"${trimmed}" is already used by another locale.`
    return null
  }

  function handleAddLocale(code: string, label: string): string | null {
    const trimmedCode = code.trim()
    if (!trimmedCode) return 'Locale code is required.'
    if (!LOCALE_CODE_PATTERN.test(trimmedCode)) {
      return 'Locale codes use letters, digits, and hyphens only (e.g. "de", "fr-CH").'
    }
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
                validatePrefix={(raw) => validatePathPrefix(locale.code, raw)}
                validateDomain={(raw) => validateLocaleDomain(locale.code, raw)}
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
  /** Returns an inline error for a proposed path prefix, or null when valid. */
  validatePrefix: (rawPrefix: string) => string | null
  /** Returns an inline error for a proposed domain, or null when valid. */
  validateDomain: (rawDomain: string) => string | null
  onUpdate: (patch: Partial<LocaleConfig>) => void
  onRemove: () => void
}

function LocaleRow({ locale, isDefault, validatePrefix, validateDomain, onUpdate, onRemove }: LocaleRowProps) {
  const publishedId = `lang-published-${locale.code}`
  const fallbackId = `lang-fallback-${locale.code}`
  const pathId = `lang-path-${locale.code}`
  const domainId = `lang-domain-${locale.code}`
  const [prefixError, setPrefixError] = useState<string | null>(null)
  const [domainError, setDomainError] = useState<string | null>(null)

  function commitPrefix(raw: string) {
    const error = validatePrefix(raw)
    if (error) {
      setPrefixError(error)
      return
    }
    setPrefixError(null)
    onUpdate({ pathPrefix: raw.trim() || undefined })
  }

  function commitDomain(raw: string) {
    const error = validateDomain(raw)
    if (error) {
      setDomainError(error)
      return
    }
    setDomainError(null)
    const trimmed = raw.trim()
    onUpdate({ domain: trimmed ? trimmed.toLowerCase() : undefined })
  }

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
            invalid={!!prefixError}
            onBlur={(e) => commitPrefix(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          {prefixError && (
            <p role="alert" className={s.localeError}>
              {prefixError}
            </p>
          )}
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
            disabled={isDefault}
            invalid={!!domainError}
            onBlur={(e) => commitDomain(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          {isDefault ? (
            <p className={s.fieldHint}>
              Domain routing doesn't apply to the default locale — it's always served at the site
              root.
            </p>
          ) : (
            <p className={s.fieldHint}>
              Optional — served at this domain's root instead of the path prefix. The main site's
              prefix path 301s here once configured, and this domain's DNS must point at this
              installation.
            </p>
          )}
          {domainError && (
            <p role="alert" className={s.localeError}>
              {domainError}
            </p>
          )}
        </div>
      </div>

      {!isDefault && <BulkTranslateControl localeCode={locale.code} localeLabel={locale.label} />}
    </div>
  )
}

// ─── BulkTranslateControl ───────────────────────────────────────────────────

interface BulkTranslateControlProps {
  localeCode: string
  localeLabel: string
}

/**
 * "Translate all content" — starts/cancels a background bulk translation run
 * for one secondary locale (P3-6) and shows its live progress or last-run
 * summary. State/polling lives in `useBulkTranslateRun`; this component is
 * purely presentational over that hook.
 */
function BulkTranslateControl({ localeCode, localeLabel }: BulkTranslateControlProps) {
  const [mode, setMode] = useState<TranslateMode>('missing')
  const { run, starting, cancelling, start, cancel } = useBulkTranslateRun(localeCode, localeLabel)
  const isRunning = run?.status === 'running'

  return (
    <div className={s.localeBulkTranslate}>
      <span className={s.label}>Bulk translation</span>
      <div className={s.localeBulkTranslateRow}>
        <Select
          fieldSize="sm"
          value={mode}
          disabled={isRunning}
          options={BULK_MODE_OPTIONS}
          onChange={(e) => setMode(e.target.value as TranslateMode)}
          aria-label={`Translation mode for ${localeLabel}`}
        />
        {isRunning ? (
          <Button variant="secondary" size="sm" onClick={cancel} disabled={cancelling}>
            {cancelling ? <LoaderIcon size={14} aria-hidden="true" /> : null}
            Cancel
          </Button>
        ) : (
          <Button variant="secondary" size="sm" onClick={() => start(mode)} disabled={starting}>
            {starting ? <LoaderIcon size={14} aria-hidden="true" /> : <SparklesSolidIcon size={14} aria-hidden="true" />}
            Translate all content
          </Button>
        )}
      </div>

      {isRunning && run && (
        <p className={s.localeBulkProgress} role="status">
          {run.done} of {run.total} translated{run.failed > 0 ? `, ${run.failed} failed` : ''}
        </p>
      )}

      {!isRunning && run && (
        <p
          className={run.status === 'failed' ? s.localeBulkSummaryError : s.localeBulkSummary}
          role={run.status === 'failed' ? 'alert' : 'status'}
        >
          {bulkRunSummary(run)}
        </p>
      )}
    </div>
  )
}

/** Human-readable last-run summary line for a terminal (non-running) run. */
function bulkRunSummary(run: TranslationRun): string {
  if (run.status === 'completed') {
    return run.failed > 0
      ? `Completed — ${run.done} translated, ${run.failed} failed.`
      : `Completed — ${run.done} translated.`
  }
  if (run.status === 'failed') {
    return `Translation failed: ${run.error ?? 'Unknown error'}`
  }
  // 'cancelled'
  return `Cancelled — ${run.done} of ${run.total} translated before stopping.`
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
