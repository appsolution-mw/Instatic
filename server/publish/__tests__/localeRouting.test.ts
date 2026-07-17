import { describe, expect, test } from 'bun:test'
import type { ResolvedLocale } from '@core/page-tree'
import { resolveRequestLocale } from '../localeRouting'

const de: ResolvedLocale = { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true }
const en: ResolvedLocale = { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false }
const fr: ResolvedLocale = { code: 'fr', label: 'Français', basePath: '/fr', published: false, fallback: 'hide', isDefault: false }
const locales = [de, en, fr]

describe('resolveRequestLocale', () => {
  test('no prefix → default locale, path untouched', () => {
    expect(resolveRequestLocale('/about', locales)).toEqual({ locale: de, innerPath: '/about' })
    expect(resolveRequestLocale('/', locales)).toEqual({ locale: de, innerPath: '/' })
  })
  test('prefix strips to inner path', () => {
    expect(resolveRequestLocale('/en/about', locales)).toEqual({ locale: en, innerPath: '/about' })
    expect(resolveRequestLocale('/en', locales)).toEqual({ locale: en, innerPath: '/' })
    expect(resolveRequestLocale('/en/', locales)).toEqual({ locale: en, innerPath: '/' })
  })
  test('unpublished locale prefix does NOT match', () => {
    expect(resolveRequestLocale('/fr/about', locales).locale).toBe(de)
  })
  test('prefix must be a whole segment', () => {
    expect(resolveRequestLocale('/env/about', locales).locale).toBe(de)
  })
  test('single-locale site: everything is default', () => {
    expect(resolveRequestLocale('/en/about', [de]).locale).toBe(de)
  })
})
