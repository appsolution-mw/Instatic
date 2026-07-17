/**
 * base.locale-switcher canvas preview.
 *
 * The publisher-injected `_resolvedLocaleNav` is a server-render concern and is
 * absent on the canvas, so the preview resolves the same data from the editor
 * store instead: the site's published locales (`resolveSiteLocales`) with the
 * active locale marked current. It renders the same `<nav>` shape the publisher
 * emits so the author sees a faithful preview, and falls back to a placeholder
 * strip when fewer than two locales are published (where the published module
 * renders nothing) so the node stays visible and selectable on canvas.
 */
import React from 'react'
import type { ModuleComponentProps } from '@core/module-engine'
import { resolveSiteLocales } from '@core/page-tree'
import { useEditorStore } from '@site/store/store'
import { CanvasModulePlaceholder } from '@ui/components/CanvasModulePlaceholder'
import { GlobeSolidIcon } from 'pixel-art-icons/icons/globe-solid'
import type { LocaleSwitcherStoredProps } from './props'

export const LocaleSwitcherEditor: React.FC<ModuleComponentProps<LocaleSwitcherStoredProps>> = ({
  mcClassName,
  nodeWrapperProps,
}) => {
  const settings = useEditorStore((s) => s.site?.settings ?? null)
  const activeLocale = useEditorStore((s) => s.activeLocale)

  const published = settings ? resolveSiteLocales(settings).filter((l) => l.published) : []
  const currentCode = activeLocale ?? published.find((l) => l.isDefault)?.code ?? published[0]?.code

  if (published.length < 2) {
    return React.createElement(
      'nav',
      { ...nodeWrapperProps, 'aria-label': 'Languages', className: mcClassName || undefined },
      <CanvasModulePlaceholder
        variant="inline"
        icon={<GlobeSolidIcon size={16} />}
        label="Language switcher — publish more languages in Settings"
      />,
    )
  }

  return React.createElement(
    'nav',
    { ...nodeWrapperProps, 'aria-label': 'Languages', className: mcClassName || undefined },
    published.map((locale) =>
      locale.code === currentCode
        ? React.createElement('span', { key: locale.code, 'aria-current': 'true', lang: locale.code }, locale.label)
        : React.createElement('a', { key: locale.code, href: `${locale.basePath}/`, hrefLang: locale.code, lang: locale.code }, locale.label),
    ),
  )
}
