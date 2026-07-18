/**
 * SiteSettings — per-site configuration stored in SiteDocument.settings.
 * Mirrors `validateSettings` in `validate.ts` (lines ~614–633).
 *
 * Color tokens — REMOVED.
 *
 * The legacy `site.settings.colorTokens` field was the original raw
 * design-token shape (`{ '--color-primary': '#6366f1', ... }`) emitted into a
 * `:root {}` block in the published `framework.css`. It has been fully
 * superseded by the structured framework Color settings
 * (`site.settings.framework.colors`), which is what the editor's Colors panel
 * reads from and writes to.
 *
 * Keeping both paths around silently injected ghost tokens into every fresh
 * project (the old `DEFAULT_COLOR_TOKENS` had seven `#6366f1`-family defaults)
 * that the user could not see or remove via the UI. Per CLAUDE.md ("we are
 * pre-release, don't leave both an old and new implementation side-by-side")
 * the legacy field has been removed entirely; persisted snapshots that still
 * carry a `colorTokens` key are silently dropped on parse.
 *
 * For tolerant parsing (with fallbacks for invalid sub-fields), use
 * `parseSiteSettings` instead of `parseValue(SiteSettingsSchema, raw)`.
 *
 * Constraint #269: no imports from editor / editor-store here.
 */

import { Type, type Static } from '@core/utils/typeboxHelpers'
import { compiledCheck } from '@core/utils/typeboxCompiler'
import { FrameworkSettingsSchema } from '@core/framework-schema'
import { SiteFontsSettingsSchema, parseSiteFontsSettings } from '@core/fonts'

// ---------------------------------------------------------------------------
// Localization schemas
// ---------------------------------------------------------------------------

export const LocaleConfigSchema = Type.Object({
  /** BCP-47 tag: "de", "en", "fr-CH". */
  code: Type.String({ minLength: 1 }),
  /** Display name shown in the admin UI and the locale switcher. */
  label: Type.String(),
  /** URL prefix segment (no slashes). Defaults to `code`. Ignored for the default locale. */
  pathPrefix: Type.Optional(Type.String()),
  /** Optional dedicated host for a SECONDARY locale — served at its own root instead of a path prefix (ignored for the default locale). See docs/features/localization.md → "Domain routing". */
  domain: Type.Optional(Type.String()),
  /** Per-locale publish toggle — unpublished locales are never routed, baked, or listed. */
  published: Type.Boolean(),
  /** Untranslated pages: render primary content at the localized URL, or 404. */
  fallback: Type.Union([Type.Literal('primary'), Type.Literal('hide')]),
})
export type LocaleConfig = Static<typeof LocaleConfigSchema>

export const LocalizationSettingsSchema = Type.Object({
  defaultLocale: Type.String({ minLength: 1 }),
  locales: Type.Array(LocaleConfigSchema),
})
export type LocalizationSettings = Static<typeof LocalizationSettingsSchema>

// ---------------------------------------------------------------------------
// SiteSettingsSchema
// ---------------------------------------------------------------------------

export const SiteSettingsSchema = Type.Object({
  metaTitle: Type.Optional(Type.String()),
  metaDescription: Type.Optional(Type.String()),
  faviconUrl: Type.Optional(Type.String()),
  /** Absolute origin of the published site (e.g. https://example.com). Required for hreflang + sitemap emission. */
  siteUrl: Type.Optional(Type.String()),
  /** Multi-language configuration — absent means single-language site. */
  localization: Type.Optional(LocalizationSettingsSchema),
  /** Structured framework token settings — absent means framework disabled. */
  framework: Type.Optional(FrameworkSettingsSchema),
  /** Library of installed fonts — absent when no fonts added. */
  fonts: Type.Optional(SiteFontsSettingsSchema),
  /** Keyboard shortcut overrides — defaults to {} — handled in parseSiteSettings. */
  shortcuts: Type.Record(Type.String(), Type.String()),
})

export type SiteSettings = Static<typeof SiteSettingsSchema>

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_SITE_SETTINGS: SiteSettings = {
  shortcuts: {},
}

// ---------------------------------------------------------------------------
// Tolerant parsing
// ---------------------------------------------------------------------------

/**
 * Parse SiteSettings, providing fallbacks for all resilient fields.
 *
 * Persisted snapshots from older versions may carry a top-level `colorTokens`
 * field — that legacy data path was removed in favour of the structured
 * framework Color settings (`framework.colors`). Any persisted `colorTokens`
 * key is silently dropped here (no migration: per CLAUDE.md, the dev DB is
 * disposable and there are no production users).
 */
export function parseSiteSettings(raw: unknown): SiteSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_SITE_SETTINGS
  const r = raw as Record<string, unknown>

  const shortcuts: Record<string, string> = {}
  if (r.shortcuts && typeof r.shortcuts === 'object' && !Array.isArray(r.shortcuts)) {
    for (const [k, v] of Object.entries(r.shortcuts as Record<string, unknown>)) {
      if (typeof v === 'string') shortcuts[k] = v
    }
  }

  const framework = compiledCheck(FrameworkSettingsSchema, r.framework)
    ? (r.framework as SiteSettings['framework'])
    : undefined

  const fonts = r.fonts != null ? parseSiteFontsSettings(r.fonts) : undefined

  const localization = compiledCheck(LocalizationSettingsSchema, r.localization)
    ? (r.localization as LocalizationSettings)
    : typeof r.language === 'string' && r.language.trim() !== ''
      // Legacy single-language field: fold into the localization shape so no
      // persisted information is lost. `language` itself is no longer a field.
      ? {
          defaultLocale: r.language,
          locales: [{ code: r.language, label: r.language, published: true, fallback: 'primary' as const }],
        }
      : undefined

  return {
    ...(typeof r.metaTitle === 'string' ? { metaTitle: r.metaTitle } : {}),
    ...(typeof r.metaDescription === 'string' ? { metaDescription: r.metaDescription } : {}),
    ...(typeof r.faviconUrl === 'string' ? { faviconUrl: r.faviconUrl } : {}),
    ...(typeof r.siteUrl === 'string' ? { siteUrl: r.siteUrl } : {}),
    ...(localization ? { localization } : {}),
    framework,
    fonts,
    shortcuts,
  }
}

// ---------------------------------------------------------------------------
// Localization helpers
// ---------------------------------------------------------------------------

export interface ResolvedLocale {
  code: string
  label: string
  /** '' for the default locale, '/<prefix>' for secondary locales. */
  basePath: string
  domain?: string
  published: boolean
  fallback: 'primary' | 'hide'
  isDefault: boolean
}

export function getDefaultLocaleCode(settings: SiteSettings): string {
  return settings.localization?.defaultLocale ?? 'en'
}

/**
 * Normalize the localization config into the ordered locale list every
 * consumer (router, publisher, editor) works with. Always returns at least
 * one entry; the default locale is always first with basePath ''.
 */
export function resolveSiteLocales(settings: SiteSettings): ResolvedLocale[] {
  const loc = settings.localization
  if (!loc || loc.locales.length === 0) {
    const code = getDefaultLocaleCode(settings)
    return [{ code, label: code, basePath: '', published: true, fallback: 'primary', isDefault: true }]
  }
  const toResolved = (l: LocaleConfig, isDefault: boolean): ResolvedLocale => ({
    code: l.code,
    label: l.label,
    basePath: isDefault ? '' : `/${(l.pathPrefix?.trim() || l.code).replace(/^\/+|\/+$/g, '')}`,
    ...(l.domain ? { domain: l.domain } : {}),
    published: isDefault ? true : l.published,
    fallback: l.fallback,
    isDefault,
  })
  const def = loc.locales.find((l) => l.code === loc.defaultLocale) ?? loc.locales[0]
  return [
    toResolved(def, true),
    ...loc.locales.filter((l) => l !== def).map((l) => toResolved(l, false)),
  ]
}
