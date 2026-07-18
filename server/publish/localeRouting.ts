/**
 * Host- and path-prefix → locale resolution for the public router.
 *
 * A request maps to a locale in one of two ways:
 *   1. Host/domain — when the request host equals a published SECONDARY
 *      locale's configured `domain`, that locale serves at the host root and the
 *      path is returned unchanged (there is no prefix to strip). This
 *      short-circuits the prefix scan, so a domain locale that ALSO carries a
 *      `/prefix` basePath is served by host, unqualified. A `domain` on the
 *      DEFAULT locale is ignored (see `matchDomainLocale`).
 *   2. Path prefix — the classic `/fr/about` form. The default locale (basePath
 *      '') never has a prefix and is the fallback when nothing else matches.
 *
 * Host matching compares hostnames only: the request host is lowercased and its
 * `:port` suffix stripped (`example.fr:8443` matches `example.fr`), while a
 * configured `domain` is only lowercased — a `domain` value carrying a scheme or
 * port therefore never equals a bare hostname and can never match (config
 * validation is a separate concern; resolution stays strict). Forwarded headers
 * are never consulted; callers pass `url.hostname` / the Host header, mirroring
 * the CSRF layer's discipline.
 */
import type { ResolvedLocale } from '@core/page-tree'

/**
 * Lowercase a request host, drop any `:port` suffix, and drop a single
 * trailing `.` — the absolute-FQDN form (`example.fr.`) is byte-different
 * from `example.fr` but names the same host, and browsers/clients can send
 * either. IPv6 literals (`[::1]`) are left as-is; that normalization is a
 * separate, ledgered follow-up.
 */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:.*$/, '').replace(/\.$/, '')
}

/**
 * A published SECONDARY locale whose configured `domain` equals the request
 * host, or null. Also the single source of truth for "is this host a locale
 * domain the site actually serves?" — the public-form CSRF gate
 * (`publicFormOriginAllowed`) reuses it so it accepts exactly the hosts this
 * router serves as a domain locale, never a superset. The default locale is
 * skipped even when it carries a `domain`:
 * it lives at the `siteUrl` root by definition, and the href composers
 * (`localeOriginFor` in `@core/publisher`) ignore a default-locale domain for
 * the same reason — serving it here would create an uncanonicalized duplicate
 * of the main site that no hreflang/sitemap URL ever points at.
 */
export function matchDomainLocale(host: string | undefined, locales: ResolvedLocale[]): ResolvedLocale | null {
  if (!host) return null
  const normalized = normalizeHost(host)
  if (normalized === '') return null
  for (const locale of locales) {
    if (locale.isDefault || !locale.published || !locale.domain) continue
    if (locale.domain.trim().toLowerCase() === normalized) return locale
  }
  return null
}

/** The published prefix locale matching `pathname`, with its inner path — or null. */
function matchPrefixLocale(
  pathname: string,
  locales: ResolvedLocale[],
): { locale: ResolvedLocale; innerPath: string } | null {
  for (const locale of locales) {
    if (locale.isDefault || !locale.published || locale.basePath === '') continue
    if (pathname === locale.basePath || pathname === `${locale.basePath}/`) {
      return { locale, innerPath: '/' }
    }
    if (pathname.startsWith(`${locale.basePath}/`)) {
      return { locale, innerPath: pathname.slice(locale.basePath.length) }
    }
  }
  return null
}

export function resolveRequestLocale(
  pathname: string,
  locales: ResolvedLocale[],
  host?: string,
): { locale: ResolvedLocale; innerPath: string } {
  const domainMatch = matchDomainLocale(host, locales)
  if (domainMatch) return { locale: domainMatch, innerPath: pathname }
  const prefixMatch = matchPrefixLocale(pathname, locales)
  if (prefixMatch) return prefixMatch
  return { locale: locales[0], innerPath: pathname }
}

/**
 * The canonical main site identity parsed from `settings.siteUrl`: its
 * lowercased hostname and its scheme (`'https:'` / `'http:'`). Null when
 * `siteUrl` is unset, unparseable, or not http(s). The host drives
 * canonical-main-host detection (`domainLocaleForPrefixRequest`); the scheme
 * drives the absolute origin of the canonical redirect to a locale's domain —
 * the target inherits the main site's scheme (no per-locale scheme override
 * this phase).
 */
export function parseCanonicalSite(siteUrl: string | undefined): { host: string; scheme: string } | null {
  if (!siteUrl) return null
  try {
    const url = new URL(siteUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return { host: url.hostname.toLowerCase(), scheme: url.protocol }
  } catch {
    return null
  }
}

/**
 * When the request arrives on the canonical main host (the host of
 * `settings.siteUrl`) at a domain locale's PREFIX path, return that locale and
 * its inner path — this drives the canonical 301 to the locale's own domain.
 * Returns null on any other host (dev/unknown), when there is no siteUrl, when
 * the prefix belongs to a non-domain locale, or when no prefix matches — in all
 * those cases the prefix path keeps serving.
 */
export function domainLocaleForPrefixRequest(
  pathname: string,
  locales: ResolvedLocale[],
  host: string | undefined,
  siteUrl: string | undefined,
): { locale: ResolvedLocale; innerPath: string } | null {
  const mainSite = parseCanonicalSite(siteUrl)
  if (!mainSite || !host || normalizeHost(host) !== mainSite.host) return null
  const prefixMatch = matchPrefixLocale(pathname, locales)
  if (!prefixMatch || !prefixMatch.locale.domain) return null
  return prefixMatch
}
