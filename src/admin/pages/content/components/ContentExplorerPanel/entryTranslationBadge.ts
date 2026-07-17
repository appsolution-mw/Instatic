/**
 * Badge model for a content entry's translation status (I5 — the row-level twin
 * of the Site Explorer's `translationStatusBadge`, spec §6).
 *
 * Shared by the `EntryTranslationChip` visual and the entry row's accessible
 * name so the two can never disagree. Lives outside the chip component file to
 * keep that file component-only (react-refresh rule).
 */

import type { TranslationStatus } from '@core/page-tree'

export interface EntryTranslationBadge {
  status: 'missing' | 'outdated'
  /** Locale-named sentence for the tooltip + row accessible-name suffix. */
  description: string
}

/**
 * Resolve the badge model for an entry's translation status. `null` when no
 * badge should render — primary mode (`status === null`) or an up-to-date
 * translation (`'current'`; a badge on every current entry is pure noise).
 */
export function describeEntryTranslationStatus(
  status: TranslationStatus | null,
  localeLabel: string | null,
): EntryTranslationBadge | null {
  if (status !== 'missing' && status !== 'outdated') return null
  const language = localeLabel ?? 'the active language'
  return status === 'missing'
    ? { status, description: `Not translated into ${language}` }
    : { status, description: `Translation into ${language} is outdated` }
}
