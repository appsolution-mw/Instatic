/**
 * One-shot structured model call.
 *
 * `runStructured` is the primitive under content-scale AI features (translation,
 * bulk field generation) that need a single, schema-shaped answer from the model
 * — NOT a streaming agent turn. It resolves the scope's configured provider from
 * `ai_defaults`, drives the provider through its adapter with the caller's schema
 * as the ONE available tool, forces that tool (`tool_choice`), reads the first
 * tool call's arguments, and validates them against the schema. On a validation
 * miss it retries exactly once with a corrective message naming the errors.
 *
 * It reuses the driver adapters and SSE plumbing wholesale via
 * `runSingleToolCall` — no parallel provider client, no second SSE parser. The
 * only thing it does NOT reuse from the streaming loop is the loop itself: there
 * is no tool execution, no result feedback, and no multi-round continuation.
 */

import type { DbClient } from '../../db/client'
import {
  formatValueErrors,
  safeParseValue,
  type Static,
  type TSchema,
} from '@core/utils/typeboxHelpers'
import type { AiBrowserBridge, AiMessage, AiTool, ToolScope } from '../runtime/types'
import type { AiStreamRequest, ToolContextBase } from '../drivers/types'
import type { TurnUsage } from '../drivers/http/toolLoop'
import { runSingleToolCall } from '../drivers/http/singleCall'
import { listDefaults } from '../defaults/store'
import { readCredentialById, resolveCredentialForDriver } from '../credentials/store'
import { resolveDriver } from '../drivers'
import { resolveCostUsd } from '../pricing'
import { createAuditEvent, type AuditAction } from '../../repositories/audit'
import { AiNotConfiguredError, AiStructuredCallError } from './errors'

/**
 * Audit-action base whose `.started` / `.completed` / `.failed` triple lives in
 * the audit union — derived from the union itself so it can never name an action
 * that isn't auditable. Today: `'ai.chat' | 'ai.translate'`.
 */
type StructuredAuditBase =
  Extract<AuditAction, `${string}.started`> extends `${infer Base}.started` ? Base : never

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface StructuredUsage {
  readonly promptTokens: number
  readonly completionTokens: number
  readonly cacheReadTokens: number
  readonly cacheCreationTokens: number
}

export interface StructuredResult<T> {
  readonly output: T
  readonly usage: StructuredUsage
  /**
   * USD cost of the call. Driver-supplied native cost wins (OpenRouter reports
   * per-call USD); otherwise priced from the live catalogue via `resolveCostUsd`,
   * which records 0 for free (Ollama) or uncatalogued models — the same
   * semantics the streaming persister applies to chat turns.
   */
  readonly costUsd: number
  readonly credentialId: string
  readonly modelId: string
}

export interface RunStructuredOptions<S extends TSchema> {
  /** Which per-scope AI default (`ai_defaults`) supplies the credential + model. */
  readonly scope: ToolScope
  /** The single tool the model is forced to call; its `inputSchema` shapes the output. */
  readonly tool: { readonly name: string; readonly description: string; readonly inputSchema: S }
  /** Optional extra system guidance, prepended to the built forcing instruction. */
  readonly system?: string
  /** The user turn — the content to act on. */
  readonly user: string
  readonly signal?: AbortSignal
  /** Who initiated the call, for the audit trail. */
  readonly actorUserId: string
  /**
   * Audit-action base for this call's `.started` / `.completed` / `.failed`
   * events. `runStructured` is a generic primitive, so callers name their own
   * feature; defaults to `'ai.translate'` (the original, only caller) so
   * existing callers are unchanged.
   */
  readonly auditAction?: StructuredAuditBase
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The structured call never executes tools, so no browser bridge is ever used.
 * A throwing stub makes a stray call fail loudly instead of hanging.
 */
const STRUCTURED_BRIDGE: AiBrowserBridge = {
  callBrowser() {
    throw new Error('[ai/structured] browser bridge is unavailable in a one-shot structured call')
  },
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function runStructured<S extends TSchema>(
  db: DbClient,
  opts: RunStructuredOptions<S>,
): Promise<StructuredResult<Static<S>>> {
  const { scope, tool, actorUserId } = opts
  const auditAction: StructuredAuditBase = opts.auditAction ?? 'ai.translate'

  const defaults = await listDefaults(db)
  const def = defaults.find((d) => d.scope === scope)
  if (!def) {
    throw new AiNotConfiguredError(
      `No AI provider is configured for the "${scope}" scope. Choose one in /admin/ai/defaults.`,
    )
  }

  const record = await readCredentialById(db, def.credentialId)
  if (!record) {
    throw new AiNotConfiguredError(
      `The AI default for the "${scope}" scope points at a credential that no longer exists. ` +
      `Re-select a provider in /admin/ai/defaults.`,
    )
  }

  // May throw CredentialError (rotation / corruption) — a typed error the caller
  // can surface directly.
  const resolved = await resolveCredentialForDriver(record)
  const driver = resolveDriver(record.providerId)
  const adapter = driver.buildAdapter(resolved)

  const aiTool: AiTool = {
    name: tool.name,
    description: tool.description,
    scope: 'shared',
    execution: 'server',
    inputSchema: tool.inputSchema,
    mutates: false,
  }

  const baseRequest: AiStreamRequest = {
    systemPrompt: [buildSystemText(opts.system, tool.name)],
    messages: [{ role: 'user', content: [{ kind: 'text', text: opts.user }] }],
    tools: [aiTool],
    modelId: def.modelId,
    modelCapabilities: driver.capabilities(def.modelId),
    credentials: resolved,
    signal: opts.signal ?? new AbortController().signal,
    forcedToolName: tool.name,
    bridge: STRUCTURED_BRIDGE,
    toolContextBase: buildToolContextBase(db, actorUserId, scope),
  }

  await createAuditEvent(db, {
    actorUserId,
    action: `${auditAction}.started`,
    metadata: { scope, providerId: record.providerId, modelId: def.modelId, tool: tool.name },
  })

  const usage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  // Native per-call USD cost, when the provider reports it (OpenRouter). Summed
  // across the retry attempt like the tokens; wins over catalogue pricing below,
  // mirroring the streaming persister's `usage.costUsd ?? resolveCostUsd(...)`.
  let nativeCostUsd: number | undefined
  const accumulate = (turn: TurnUsage | null): void => {
    if (!turn) return
    usage.promptTokens += turn.promptTokens
    usage.completionTokens += turn.completionTokens
    usage.cacheReadTokens += turn.cacheReadTokens ?? 0
    usage.cacheCreationTokens += turn.cacheCreationTokens ?? 0
    if (turn.costUsd != null) nativeCostUsd = (nativeCostUsd ?? 0) + turn.costUsd
  }

  // Up to two attempts: the initial forced call, then one corrective retry when
  // the tool arguments fail schema validation. A provider failure (HTTP error /
  // no tool call) is not retried — it would just fail the same way.
  let messages: AiMessage[] = baseRequest.messages
  let output: Static<S> | undefined
  let providerError: string | null = null
  let lastValidationErrors = ''

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const call = await runSingleToolCall(adapter, { ...baseRequest, messages })
    accumulate(call.usage)

    if (call.error) {
      providerError = call.error
      break
    }
    if (!call.toolCall) {
      providerError = 'The model returned no structured result — it did not call the required tool.'
      break
    }

    const parsed = safeParseValue(tool.inputSchema, call.toolCall.input)
    if (parsed.ok) {
      output = parsed.value
      break
    }

    lastValidationErrors = formatValueErrors(tool.inputSchema, call.toolCall.input)
    messages = [
      ...baseRequest.messages,
      {
        role: 'user',
        content: [
          {
            kind: 'text',
            text:
              `Your previous ${tool.name} call had invalid arguments: ${lastValidationErrors}. ` +
              `Call ${tool.name} again with corrected arguments that satisfy the schema.`,
          },
        ],
      },
    ]
  }

  if (output === undefined) {
    const reason = providerError ? 'provider' : 'invalidOutput'
    const message =
      providerError ??
      `The model returned arguments that failed schema validation after one retry: ${lastValidationErrors}`
    await createAuditEvent(db, {
      actorUserId,
      action: `${auditAction}.failed`,
      metadata: { scope, providerId: record.providerId, modelId: def.modelId, tool: tool.name, reason },
    })
    throw new AiStructuredCallError(reason, message)
  }

  const costUsd = nativeCostUsd ?? await resolveCostUsd(db, record.providerId, def.modelId, usage)

  await createAuditEvent(db, {
    actorUserId,
    action: `${auditAction}.completed`,
    metadata: {
      scope,
      providerId: record.providerId,
      modelId: def.modelId,
      tool: tool.name,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      costUsd,
    },
  })

  return {
    output,
    usage: { ...usage },
    costUsd,
    credentialId: record.id,
    modelId: def.modelId,
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Compose the system prompt. The forcing instruction is always present so
 * providers without native `tool_choice` (or that ignore it) still call the
 * tool; the caller's optional `system` is prepended as domain guidance.
 */
function buildSystemText(system: string | undefined, toolName: string): string {
  const forcing =
    `You MUST respond by calling the "${toolName}" tool exactly once with your result. ` +
    `Do not reply with plain text.`
  return system ? `${system}\n\n${forcing}` : forcing
}

/**
 * A minimal `ToolContextBase`. Nothing here is executed (the structured call
 * never runs a tool handler), but the adapters read `scope` — e.g. the OpenAI
 * driver derives its prompt-cache key from it — so it must be populated.
 */
function buildToolContextBase(db: DbClient, userId: string, scope: ToolScope): ToolContextBase {
  return {
    db,
    userId,
    capabilities: [],
    scope,
    conversationId: `structured:${scope}`,
    snapshot: null,
  }
}
