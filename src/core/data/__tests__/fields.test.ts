import { describe, expect, test } from 'bun:test'
import { isTranslatableDataField, isTranslatableDataFieldType } from '../fields'
import { DATA_FIELD_TYPES, type DataField } from '../schemas'

function field(type: DataField['type']): DataField {
  // Minimal shape per type — only `id`/`label`/`type` are read by the predicate;
  // the extra per-type required props are filled with harmless defaults.
  const base = { id: 'f', label: 'F' }
  switch (type) {
    case 'select':
    case 'multiSelect':
      return { ...base, type, options: [] } as DataField
    case 'relation':
      return { ...base, type, targetTableId: 't' } as DataField
    case 'richText':
      return { ...base, type, format: 'markdown' } as DataField
    default:
      return { ...base, type } as DataField
  }
}

describe('isTranslatableDataFieldType', () => {
  test('text-like types translate', () => {
    expect(isTranslatableDataFieldType('text')).toBe(true)
    expect(isTranslatableDataFieldType('longText')).toBe(true)
    expect(isTranslatableDataFieldType('richText')).toBe(true)
  })

  test('structural / reference / asset types do NOT translate', () => {
    for (const type of ['number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect', 'url', 'email', 'media', 'relation', 'pageTree', 'fieldSchema'] as const) {
      expect(isTranslatableDataFieldType(type)).toBe(false)
    }
  })

  test('covers every field type in DATA_FIELD_TYPES (no drift)', () => {
    // Exactly the three text-like types are translatable; the rest are not.
    const translatable = DATA_FIELD_TYPES.filter(isTranslatableDataFieldType)
    expect(translatable).toEqual(['text', 'longText', 'richText'])
  })
})

describe('isTranslatableDataField', () => {
  test('delegates to the field type', () => {
    expect(isTranslatableDataField(field('text'))).toBe(true)
    expect(isTranslatableDataField(field('richText'))).toBe(true)
    expect(isTranslatableDataField(field('number'))).toBe(false)
    expect(isTranslatableDataField(field('media'))).toBe(false)
  })
})
