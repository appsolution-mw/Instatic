import { Type, type Static } from '@core/utils/typeboxHelpers'

/**
 * base.locale-switcher has no authored props. The entire nav is derived by the
 * publisher from site settings + the current page/locale and injected as
 * `_resolvedLocaleNav` (see localeNav.ts) — there is nothing for the author to
 * configure. A `style: 'links' | 'select'` knob was considered and dropped
 * (YAGNI): a `<select>` needs inline JS to navigate, which violates the
 * clean-HTML / no-runtime / CSP contract, so links are the only correct
 * no-JS form.
 */
export const LocaleSwitcherPropsSchema = Type.Object({})

export type LocaleSwitcherStoredProps = Static<typeof LocaleSwitcherPropsSchema>
