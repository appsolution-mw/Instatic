/**
 * Badge model for a page's translation status (P2-7).
 *
 * Shared by the `TranslationStatusChip` visual and `ExplorerItemRow`'s
 * accessible-name composition so the two can never disagree. Lives outside the
 * chip component file to keep that file component-only (react-refresh rule).
 */

import type { TranslationStatus } from '@core/page-tree'

export interface TranslationStatusBadge {
  status: 'missing' | 'outdated'
  /** Locale-named sentence for the tooltip + row accessible-name suffix. */
  description: string
}

/**
 * Resolve the badge model for a page's translation status. `null` when no
 * badge should render — primary mode (`status === null`) or an up-to-date
 * translation (`'current'`).
 */
export function describeTranslationStatus(
  status: TranslationStatus | null,
  localeLabel: string | null,
): TranslationStatusBadge | null {
  if (status !== 'missing' && status !== 'outdated') return null
  const language = localeLabel ?? 'the active language'
  return status === 'missing'
    ? { status, description: `Not translated into ${language}` }
    : { status, description: `Translation into ${language} is outdated` }
}
