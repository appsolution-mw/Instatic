/**
 * Translation engine — one structured model call over a page's or row's
 * translatable surface, returning a mergeable `LocaleContentOverride` patch.
 * See `engine.ts` for the design and `inventory.ts` for the patch contract.
 */

export { translatePage, translateRow } from './engine'
export type {
  TranslatePageOptions,
  TranslateRowOptions,
  TranslateResult,
} from './engine'
export type { TranslateMode, SeoSource } from './inventory'
export { applyTranslationPatch } from './serverApply'
export type { ApplyTranslationPatchInput } from './serverApply'
