/**
 * Path-prefix → locale resolution for the public router. Host/domain
 * resolution is a later phase; this module deliberately only understands
 * prefixes. The default locale never has a prefix.
 */
import type { ResolvedLocale } from '@core/page-tree'

export function resolveRequestLocale(
  pathname: string,
  locales: ResolvedLocale[],
): { locale: ResolvedLocale; innerPath: string } {
  const defaultLocale = locales[0]
  for (const locale of locales) {
    if (locale.isDefault || !locale.published || locale.basePath === '') continue
    if (pathname === locale.basePath || pathname === `${locale.basePath}/`) {
      return { locale, innerPath: '/' }
    }
    if (pathname.startsWith(`${locale.basePath}/`)) {
      return { locale, innerPath: pathname.slice(locale.basePath.length) }
    }
  }
  return { locale: defaultLocale, innerPath: pathname }
}
