/**
 * TranslationStatusChip — per-page translation state badge for the Site
 * Explorer's pages section (P2-7).
 *
 * Renders only when a SECONDARY locale is active and the page needs attention:
 *   - `missing`  — no translation yet → neutral/achromatic chip ("it's an
 *                  absence, not an error").
 *   - `outdated` — translated once, but the primary copy has drifted → warning
 *                  STATE color (a legitimate two-layer-model use of hue).
 *   - `current`  — renders NOTHING. A badge on every up-to-date page is pure
 *                  noise; absence reads as "fine", presence flags only the rows
 *                  that need work.
 *
 * Subscribes to the store directly (not via the panel's `site` subscription) so
 * a bare locale switch — which changes `activeLocale` but not `site` — still
 * flips the badge. The status selector is memoized per page identity, so the
 * per-row subscription costs one primitive comparison in the common case.
 */

import { cn } from '@ui/cn'
import {
  useEditorStore,
  selectPageTranslationStatus,
  selectActiveSecondaryLocaleLabel,
} from '@site/store/store'
import styles from './TranslationStatusChip.module.css'

interface TranslationStatusChipProps {
  pageId: string
}

export function TranslationStatusChip({ pageId }: TranslationStatusChipProps) {
  const status = useEditorStore((s) => selectPageTranslationStatus(s, pageId))
  const localeLabel = useEditorStore(selectActiveSecondaryLocaleLabel)

  if (status === null || status === 'current') return null

  const language = localeLabel ?? 'the active language'
  const description = status === 'missing'
    ? `Not translated into ${language}`
    : `Translation into ${language} is outdated`

  return (
    <span
      className={cn(styles.chip, status === 'outdated' ? styles.outdated : styles.missing)}
      role="img"
      aria-label={description}
      title={description}
    >
      {status === 'missing' ? 'Untranslated' : 'Outdated'}
    </span>
  )
}
