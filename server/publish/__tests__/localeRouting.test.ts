import { describe, expect, test } from 'bun:test'
import type { ResolvedLocale } from '@core/page-tree'
import { domainLocaleForPrefixRequest, parseCanonicalSite, resolveRequestLocale } from '../localeRouting'

const de: ResolvedLocale = { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true }
const en: ResolvedLocale = { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false }
const fr: ResolvedLocale = { code: 'fr', label: 'Français', basePath: '/fr', published: false, fallback: 'hide', isDefault: false }
const locales = [de, en, fr]

// Domain locales keep their basePath (recon-locked): a domain match must win over
// the prefix scan and keep the path unqualified.
const frDomain: ResolvedLocale = { code: 'fr', label: 'Français', basePath: '/fr', domain: 'example.fr', published: true, fallback: 'primary', isDefault: false }
const itUnpublished: ResolvedLocale = { code: 'it', label: 'Italiano', basePath: '/it', domain: 'example.it', published: false, fallback: 'hide', isDefault: false }
const esJunkDomain: ResolvedLocale = { code: 'es', label: 'Español', basePath: '/es', domain: 'https://example.es', published: true, fallback: 'primary', isDefault: false }
const ptPortDomain: ResolvedLocale = { code: 'pt', label: 'Português', basePath: '/pt', domain: 'example.pt:8443', published: true, fallback: 'primary', isDefault: false }
const domainLocales = [de, en, frDomain, itUnpublished, esJunkDomain, ptPortDomain]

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

  test('domain match beats prefix and leaves the path unqualified', () => {
    // Host equals fr's domain: fr serves even though /fr/about is also a prefix path.
    expect(resolveRequestLocale('/fr/about', domainLocales, 'example.fr')).toEqual({ locale: frDomain, innerPath: '/fr/about' })
    expect(resolveRequestLocale('/about', domainLocales, 'example.fr')).toEqual({ locale: frDomain, innerPath: '/about' })
    expect(resolveRequestLocale('/', domainLocales, 'example.fr')).toEqual({ locale: frDomain, innerPath: '/' })
  })
  test('host match is case-insensitive and port-stripped', () => {
    expect(resolveRequestLocale('/about', domainLocales, 'EXAMPLE.FR').locale).toBe(frDomain)
    expect(resolveRequestLocale('/about', domainLocales, 'Example.FR:8443').locale).toBe(frDomain)
  })
  test('a trailing-dot absolute-FQDN host still matches (example.fr.)', () => {
    // `example.fr.` is the absolute-FQDN form of `example.fr` — same host,
    // byte-different string. Strip the single trailing dot before comparing.
    expect(resolveRequestLocale('/about', domainLocales, 'example.fr.').locale).toBe(frDomain)
    expect(resolveRequestLocale('/about', domainLocales, 'EXAMPLE.FR.:8443').locale).toBe(frDomain)
  })
  test('unpublished domain locale is ignored → falls through to prefix scan', () => {
    // it is unpublished, so its host does not short-circuit and its /it prefix does not match either.
    expect(resolveRequestLocale('/it/about', domainLocales, 'example.it')).toEqual({ locale: de, innerPath: '/it/about' })
  })
  test('unknown / undefined host falls through to the prefix scan', () => {
    expect(resolveRequestLocale('/en/about', domainLocales, 'localhost').locale).toBe(en)
    expect(resolveRequestLocale('/en/about', domainLocales, undefined).locale).toBe(en)
    expect(resolveRequestLocale('/en/about', domainLocales).locale).toBe(en)
    // A host that matches nothing → default locale, path untouched.
    expect(resolveRequestLocale('/about', domainLocales, 'unknown.example.org')).toEqual({ locale: de, innerPath: '/about' })
  })
  test('a configured domain carrying a scheme or port never matches', () => {
    // es domain is 'https://example.es' — the bare host 'example.es' must NOT match.
    expect(resolveRequestLocale('/about', domainLocales, 'example.es').locale).toBe(de)
    // pt domain is 'example.pt:8443' — the bare host 'example.pt' must NOT match.
    expect(resolveRequestLocale('/about', domainLocales, 'example.pt').locale).toBe(de)
  })
  test('a domain configured on the DEFAULT locale is ignored (default lives at the siteUrl root)', () => {
    // Serving default content at a side domain would be an uncanonicalized
    // duplicate no hreflang/sitemap URL points at — the composers
    // (localeOriginFor) ignore a default-locale domain, and so must routing.
    const deWithDomain: ResolvedLocale = { ...de, domain: 'example.de' }
    const withDefaultDomain = [deWithDomain, en, frDomain]
    // The host matching the default's domain does NOT short-circuit: prefix
    // scan still runs (en matches), and an unprefixed path stays default.
    expect(resolveRequestLocale('/en/about', withDefaultDomain, 'example.de').locale).toBe(en)
    expect(resolveRequestLocale('/about', withDefaultDomain, 'example.de')).toEqual({ locale: deWithDomain, innerPath: '/about' })
    // A secondary domain locale still matches its own host as usual.
    expect(resolveRequestLocale('/about', withDefaultDomain, 'example.fr').locale).toBe(frDomain)
  })
})

describe('parseCanonicalSite', () => {
  test('returns the lowercased hostname and scheme of a parseable http(s) URL', () => {
    expect(parseCanonicalSite('https://www.example.com')).toEqual({ host: 'www.example.com', scheme: 'https:' })
    expect(parseCanonicalSite('http://Example.COM/path')).toEqual({ host: 'example.com', scheme: 'http:' })
    expect(parseCanonicalSite('https://example.com:8443')).toEqual({ host: 'example.com', scheme: 'https:' })
  })
  test('returns null for non-http(s), unparseable, or missing values', () => {
    expect(parseCanonicalSite('ftp://example.com')).toBeNull()
    expect(parseCanonicalSite('not a url')).toBeNull()
    expect(parseCanonicalSite('')).toBeNull()
    expect(parseCanonicalSite(undefined)).toBeNull()
  })
})

describe('domainLocaleForPrefixRequest', () => {
  const siteUrl = 'https://www.example.com'
  test('canonical host + domain-locale prefix → the domain locale with innerPath', () => {
    expect(domainLocaleForPrefixRequest('/fr/about', domainLocales, 'www.example.com', siteUrl)).toEqual({ locale: frDomain, innerPath: '/about' })
    expect(domainLocaleForPrefixRequest('/fr', domainLocales, 'www.example.com', siteUrl)).toEqual({ locale: frDomain, innerPath: '/' })
  })
  test('canonical host match is case-insensitive and port-stripped', () => {
    expect(domainLocaleForPrefixRequest('/fr/about', domainLocales, 'WWW.EXAMPLE.COM:443', siteUrl)).toEqual({ locale: frDomain, innerPath: '/about' })
  })
  test('prefix of a NON-domain locale → null', () => {
    expect(domainLocaleForPrefixRequest('/en/about', domainLocales, 'www.example.com', siteUrl)).toBeNull()
  })
  test('no prefix match (default path) → null', () => {
    expect(domainLocaleForPrefixRequest('/about', domainLocales, 'www.example.com', siteUrl)).toBeNull()
  })
  test('dev / unknown host → null (prefix keeps serving)', () => {
    expect(domainLocaleForPrefixRequest('/fr/about', domainLocales, 'localhost', siteUrl)).toBeNull()
    expect(domainLocaleForPrefixRequest('/fr/about', domainLocales, undefined, siteUrl)).toBeNull()
  })
  test('no siteUrl (no canonical main host) → null', () => {
    expect(domainLocaleForPrefixRequest('/fr/about', domainLocales, 'www.example.com', undefined)).toBeNull()
  })
})
