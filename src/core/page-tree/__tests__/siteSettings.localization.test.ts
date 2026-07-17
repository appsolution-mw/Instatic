import { describe, expect, test } from 'bun:test'
import { getDefaultLocaleCode, parseSiteSettings, resolveSiteLocales } from '../siteSettings'

describe('localization settings', () => {
  test('no localization → implicit single default locale en', () => {
    const s = parseSiteSettings({ shortcuts: {} })
    expect(getDefaultLocaleCode(s)).toBe('en')
    const locales = resolveSiteLocales(s)
    expect(locales).toHaveLength(1)
    expect(locales[0]).toMatchObject({ code: 'en', basePath: '', isDefault: true, published: true, fallback: 'primary' })
  })

  test('legacy language string converts to localization', () => {
    const s = parseSiteSettings({ language: 'de', shortcuts: {} })
    expect(getDefaultLocaleCode(s)).toBe('de')
    expect(resolveSiteLocales(s)[0].code).toBe('de')
    expect('language' in s).toBe(false)
  })

  test('full localization config resolves with default first and prefix defaults', () => {
    const s = parseSiteSettings({
      shortcuts: {},
      localization: {
        defaultLocale: 'de',
        locales: [
          { code: 'en', label: 'English', published: true, fallback: 'primary' },
          { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
          { code: 'fr', label: 'Français', pathPrefix: 'francais', published: false, fallback: 'hide' },
        ],
      },
    })
    const locales = resolveSiteLocales(s)
    expect(locales.map((l) => l.code)).toEqual(['de', 'en', 'fr'])
    expect(locales[0]).toMatchObject({ basePath: '', isDefault: true })
    expect(locales[1]).toMatchObject({ basePath: '/en', isDefault: false })
    expect(locales[2]).toMatchObject({ basePath: '/francais', published: false, fallback: 'hide' })
  })

  test('invalid localization payload is dropped, not thrown', () => {
    const s = parseSiteSettings({ shortcuts: {}, localization: { defaultLocale: 42 } })
    expect(s.localization).toBeUndefined()
  })

  test('siteUrl round-trips and trailing slash is trimmed by resolver consumers later', () => {
    const s = parseSiteSettings({ shortcuts: {}, siteUrl: 'https://example.com' })
    expect(s.siteUrl).toBe('https://example.com')
  })
})
