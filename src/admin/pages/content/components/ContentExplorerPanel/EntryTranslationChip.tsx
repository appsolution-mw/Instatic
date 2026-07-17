/**
 * EntryTranslationChip — per-entry translation-status badge for the Content
 * Explorer's entry list (I5, spec §6). The row-level twin of the Site
 * Explorer's `TranslationStatusChip`.
 *
 * Purely presentational: the entry row resolves the status and threads the same
 * description into the row button's accessible name. The chip is `aria-hidden`
 * so the status is not announced twice, and keeps the visual `title` tooltip.
 *
 * States:
 *   - `missing`  — no translation yet → neutral/achromatic chip.
 *   - `outdated` — translated once, but the primary copy drifted → warning STATE
 *                  color (a legitimate two-layer-model use of hue).
 *   - `current`  — never rendered: absence reads as "fine", presence flags only
 *                  the rows that need work.
 */

import { cn } from '@ui/cn'
import type { EntryTranslationBadge } from './entryTranslationBadge'
import styles from './EntryTranslationChip.module.css'

export function EntryTranslationChip({ status, description }: EntryTranslationBadge) {
  return (
    <span
      className={cn(styles.chip, status === 'outdated' ? styles.outdated : styles.missing)}
      aria-hidden="true"
      title={description}
    >
      {status === 'missing' ? 'Untranslated' : 'Outdated'}
    </span>
  )
}
