/**
 * base.locale-switcher — visitor-facing language navigation.
 *
 * Emits a bare semantic `<nav aria-label="Languages">` containing one link per
 * published locale, pointing at the current page's URL under that locale. The
 * locale being viewed renders as a non-link `<span aria-current="true">` (you
 * are already on it). No default class, no default CSS, and NO JavaScript —
 * navigation is plain `<a href>`, so the switcher works with scripting off and
 * needs no CSP relaxation. A `<select>` variant was deliberately not built: it
 * would require inline JS to navigate on change, which the clean-HTML contract
 * forbids.
 *
 * The nav data is derived entirely by the publisher (`buildLocaleNav`) and
 * injected as `_resolvedLocaleNav` before render() runs — the module never
 * reads site settings. When fewer than two locales are published (or the
 * publisher didn't inject the nav, e.g. the editor canvas preview), render()
 * returns empty HTML.
 */
import type { ModuleDefinition } from '@core/module-engine'
import type { ResolvedLocaleNav } from '@core/publisher'
import { registry } from '@core/module-engine'
import { GlobeSolidIcon } from 'pixel-art-icons/icons/globe-solid'
import { Value } from '@core/utils/typeboxHelpers'
import { escapeHtml, safeUrl } from '@modules/base/utils/escape'
import { LocaleSwitcherEditor } from './LocaleSwitcherEditor'
import { LocaleSwitcherPropsSchema, type LocaleSwitcherStoredProps } from './props'

/**
 * Full render-time props. The authored schema is empty; the publisher injects
 * `_resolvedLocaleNav` after `validateNodeProps`, so it is NOT declared in
 * `LocaleSwitcherPropsSchema` (it bypasses schema cleaning via the merge in
 * validateNodeProps). `& Record<string, unknown>` satisfies the
 * ModuleDefinition<TProps> constraint.
 */
type LocaleSwitcherProps = LocaleSwitcherStoredProps & {
  _resolvedLocaleNav?: ResolvedLocaleNav
} & Record<string, unknown>

export const LocaleSwitcherModule: ModuleDefinition<LocaleSwitcherProps> = {
  id: 'base.locale-switcher',
  name: 'Language Switcher',
  description: 'Links to this page in each published language.',
  category: 'Interactive',
  version: '1.0.0',
  icon: GlobeSolidIcon,
  trusted: true,
  canHaveChildren: false,

  schema: {},

  propsSchema: LocaleSwitcherPropsSchema,

  defaults: Value.Create(LocaleSwitcherPropsSchema),

  component: LocaleSwitcherEditor,

  // The rendered root is always <nav> when the module emits anything; the
  // layers-panel badge reflects that intent (the publisher-injected nav data
  // isn't present on the node in the editor).
  htmlTag: 'nav',

  render: (props) => {
    const nav = props._resolvedLocaleNav
    // Nothing to switch between (single-locale site, or nav not injected —
    // e.g. the editor canvas). Emit no markup.
    if (!nav || nav.items.length < 2) return { html: '' }

    const links = nav.items
      .map((item) => {
        // `_resolvedLocaleNav` is injected AFTER escapeProps, so its strings
        // are raw: HTML-escape the label/code and validate+escape the href here.
        const label = escapeHtml(item.label)
        const lang = escapeHtml(item.code)
        if (item.isCurrent) {
          return `<span aria-current="true" lang="${lang}">${label}</span>`
        }
        return `<a href="${safeUrl(item.href)}" hreflang="${lang}" lang="${lang}">${label}</a>`
      })
      .join('')

    return { html: `<nav aria-label="Languages">${links}</nav>` }
  },
}

registry.registerOrReplace(LocaleSwitcherModule)
