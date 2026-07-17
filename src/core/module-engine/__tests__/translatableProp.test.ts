/**
 * isTranslatableProp — identifies which of a module's props hold
 * human-authored, translatable text. Tested against the REAL base module
 * definitions so the rule can never drift from the actual control types.
 */
import { describe, it, expect } from 'bun:test'

import { isTranslatableProp } from '../translatableProp'
import { ButtonModule } from '@modules/base/button'
import { TextModule } from '@modules/base/text'
import { ImageModule } from '@modules/base/image'
import { LinkModule } from '@modules/base/link'

describe('isTranslatableProp', () => {
  it('button: text-like label is translatable, select variant is not', () => {
    // `label` is a `text` control AND the inlineTextEdit prop.
    expect(isTranslatableProp(ButtonModule, 'label')).toBe(true)
    // `target` is a `select`.
    expect(isTranslatableProp(ButtonModule, 'target')).toBe(false)
    // `href` is a `url` (link reference) — not translatable copy.
    expect(isTranslatableProp(ButtonModule, 'href')).toBe(false)
    // `disabled` is a `toggle`.
    expect(isTranslatableProp(ButtonModule, 'disabled')).toBe(false)
  })

  it('text: textarea content is translatable, select tag is not', () => {
    expect(isTranslatableProp(TextModule, 'text')).toBe(true)
    expect(isTranslatableProp(TextModule, 'tag')).toBe(false)
  })

  it('image: src (image control) is not translatable', () => {
    expect(isTranslatableProp(ImageModule, 'src')).toBe(false)
    expect(isTranslatableProp(ImageModule, 'loading')).toBe(false)
    // The image module has no `alt` prop — alt text lives on the library
    // asset, so there is nothing to translate at the node-prop level.
    expect(isTranslatableProp(ImageModule, 'alt')).toBe(false)
  })

  it('link: inlineTextEdit prop and text control are translatable, url is not', () => {
    expect(isTranslatableProp(LinkModule, 'text')).toBe(true)
    expect(isTranslatableProp(LinkModule, 'href')).toBe(false)
  })

  it('unknown props are not translatable', () => {
    expect(isTranslatableProp(ButtonModule, 'nonexistent')).toBe(false)
  })

  it('undefined definition (unregistered module) yields false, never throws', () => {
    // Mirrors the admin composition `(t, k) => isTranslatableProp(registry.get(t), k)`
    // where `registry.get` returns undefined for uninstalled plugin modules.
    expect(isTranslatableProp(undefined, 'label')).toBe(false)
  })

  it('inlineTextEdit prop is translatable even without a matching schema control', () => {
    const fauxModule = {
      ...ButtonModule,
      inlineTextEdit: { prop: 'ghost' },
      schema: {},
    }
    expect(isTranslatableProp(fauxModule, 'ghost')).toBe(true)
  })
})
