/**
 * One-shot structured model call — the non-streaming, schema-shaped counterpart
 * to the streaming agent runtime. See `runStructured.ts` for the design.
 */

export { runStructured } from './runStructured'
export type {
  RunStructuredOptions,
  StructuredResult,
  StructuredUsage,
} from './runStructured'
export {
  AiNotConfiguredError,
  AiStructuredCallError,
  type AiStructuredFailureReason,
} from './errors'
