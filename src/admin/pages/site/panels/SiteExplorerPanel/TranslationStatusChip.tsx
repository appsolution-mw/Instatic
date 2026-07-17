/**
 * TranslationStatusChip — per-page translation state badge for the Site
 * Explorer's pages section (P2-7).
 *
 * Purely presentational: `ExplorerItemRow` resolves the status via the store
 * selectors (one subscription per row) and threads the same description into
 * the row Button's accessible name — the row's `aria-label` prunes the button
 * subtree from the accessible tree, so a label on this span alone would be
 * unreachable by assistive tech. The chip keeps the visual `title` tooltip and
 * marks itself `aria-hidden` so the status is not exposed twice.
 *
 * States:
 *   - `missing`  — no translation yet → neutral/achromatic chip ("it's an
 *                  absence, not an error").
 *   - `outdated` — translated once, but the primary copy has drifted → warning
 *                  STATE color (a legitimate two-layer-model use of hue).
 *   - `current`  — never rendered. A badge on every up-to-date page is pure
 *                  noise; absence reads as "fine", presence flags only the rows
 *                  that need work.
 */

import { cn } from '@ui/cn'
import type { TranslationStatusBadge } from './translationStatusBadge'
import styles from './TranslationStatusChip.module.css'

export function TranslationStatusChip({ status, description }: TranslationStatusBadge) {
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
