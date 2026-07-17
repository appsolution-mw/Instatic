/**
 * isTranslatableProp — the single rule for which of a module's props hold
 * human-authored copy that a translator should localize.
 *
 * A prop is translatable when EITHER:
 *   - it is the module's `inlineTextEdit.prop` (the double-click canvas text
 *     surface — always human copy), OR
 *   - its Properties-panel control is a text-like type: `text`, `textarea`, or
 *     `richtext`.
 *
 * Deliberately EXCLUDED: `select` / `toggle` / `number` / `color` (structural
 * or stylistic choices), `url` (link reference), `image` / `media` / `svg`
 * (asset references), and `dataTable`/`group` (bindings/layout). These are not
 * free-text copy — translating them would break routing or rendering.
 *
 * Registry-free: takes the resolved `ModuleDefinition` directly so `@core` never
 * reaches into the module registry. The admin composes
 * `(nodeType, propKey) => isTranslatableProp(registry.get(nodeType), propKey)`.
 * `registry.get` returns `undefined` for unregistered modules (e.g. a page
 * carrying nodes from an uninstalled plugin), so `undefined` is accepted and
 * yields `false` — an unknown module contributes no translatable props.
 */
import type { ModuleDefinition } from './types'
import type { PropertyControl, PropertySchema } from './propertySchema'

const TRANSLATABLE_CONTROL_TYPES: ReadonlySet<PropertyControl['type']> = new Set([
  'text',
  'textarea',
  'richtext',
])

/**
 * Resolve the control for a flat prop key. Props are flat, but a control may be
 * nested inside a `group` (visual grouping only — it does not nest the data
 * shape), so we descend into group children to find it.
 */
function findControl(schema: PropertySchema, propKey: string): PropertyControl | undefined {
  const direct = schema[propKey]
  if (direct) return direct
  for (const control of Object.values(schema)) {
    if (control.type === 'group') {
      const nested = findControl(control.children, propKey)
      if (nested) return nested
    }
  }
  return undefined
}

export function isTranslatableProp(
  definition: ModuleDefinition | undefined,
  propKey: string,
): boolean {
  if (!definition) return false
  if (definition.inlineTextEdit?.prop === propKey) return true
  const control = findControl(definition.schema, propKey)
  return control ? TRANSLATABLE_CONTROL_TYPES.has(control.type) : false
}
