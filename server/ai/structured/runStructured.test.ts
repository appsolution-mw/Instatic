import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { Type } from '@core/utils/typeboxHelpers'
import { createSqliteClient } from '../../db/sqlite'
import { sqliteMigrations } from '../../db/migrations-sqlite'
import { runMigrations } from '../../db/runMigrations'
import type { DbClient } from '../../db/client'
import { createCredentialForUser } from '../credentials/store'
import { setDefaultForScope } from '../defaults/store'
import { listAuditEvents } from '../../repositories/audit'
import { runStructured } from './runStructured'
import { AiNotConfiguredError, AiStructuredCallError } from './errors'

// ---------------------------------------------------------------------------
// Fake HTTP harness — record request bodies, reply with a canned SSE stream.
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch

interface RecordedCall {
  url: string
  body: Record<string, unknown> | null
}

let calls: RecordedCall[] = []

/** Build a `text/event-stream` Response from a list of provider SSE events. */
function sseResponse(events: unknown[]): Response {
  const body =
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/**
 * Install a fetch stub. `handler(url, body, callIndex)` returns the Response for
 * each provider call. Requests to the OpenRouter pricing catalogue are short-
 * circuited to an empty catalogue so `resolveCostUsd` never touches the network.
 */
function stubFetch(
  handler: (url: string, body: Record<string, unknown> | null, callIndex: number) => Response,
): void {
  calls = []
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const u = String(url)
    // The pricing catalogue (GET openrouter.ai/api/v1/models) — NOT the
    // OpenRouter driver endpoint (/api/v1/responses), which must reach `handler`.
    if (u.includes('openrouter.ai/api/v1/models')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null
    const index = calls.length
    calls.push({ url: u, body })
    return handler(u, body, index)
  }) as unknown as typeof fetch
}

afterEach(() => {
  globalThis.fetch = realFetch
})

// ---------------------------------------------------------------------------
// Canned provider streams
// ---------------------------------------------------------------------------

/** Anthropic tool_use stream returning `input` as the tool arguments. */
function anthropicToolStream(name: string, input: unknown): unknown[] {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_1', name } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

/** chat/completions tool_call stream returning `input` as the arguments. */
function chatToolStream(name: string, input: unknown): unknown[] {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: JSON.stringify(input) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 4 } },
  ]
}

// ---------------------------------------------------------------------------
// DB fixture
// ---------------------------------------------------------------------------

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  await db`
    insert into users (id, email, email_normalized, display_name, password_hash, role_id)
    values ('u1', 'u1@example.com', 'u1@example.com', 'User One', 'x', 'owner')
  `
  return db
}

async function setAnthropicDefault(db: DbClient): Promise<string> {
  const cred = await createCredentialForUser(db, 'u1', {
    providerId: 'anthropic',
    authMode: 'apiKey',
    displayLabel: 'Claude',
    apiKey: 'sk-test',
  })
  await setDefaultForScope(db, 'content', cred.id, 'claude-test-model', 'u1')
  return cred.id
}

async function setCompatDefault(db: DbClient): Promise<string> {
  const cred = await createCredentialForUser(db, 'u1', {
    providerId: 'openai-compatible',
    authMode: 'baseUrl',
    displayLabel: 'Local',
    baseUrl: 'http://localhost:1234',
  })
  await setDefaultForScope(db, 'content', cred.id, 'local-model', 'u1')
  return cred.id
}

async function setOpenRouterDefault(db: DbClient): Promise<string> {
  const cred = await createCredentialForUser(db, 'u1', {
    providerId: 'openrouter',
    authMode: 'apiKey',
    displayLabel: 'OpenRouter',
    apiKey: 'sk-or-test',
  })
  await setDefaultForScope(db, 'content', cred.id, 'vendor/uncatalogued-model', 'u1')
  return cred.id
}

/** OpenAI-Responses tool_call stream (OpenRouter) with a native USD cost. */
function responsesToolStream(name: string, input: unknown, cost: number): unknown[] {
  return [
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name, arguments: JSON.stringify(input) } },
    { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 6, cost } } },
  ]
}

const TranslateSchema = Type.Object({ text: Type.String() })
const translateTool = {
  name: 'translate',
  description: 'Return the translated text.',
  inputSchema: TranslateSchema,
}

let db: DbClient
beforeEach(async () => {
  db = await freshDb()
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('runStructured — defaults resolution', () => {
  it('throws AiNotConfiguredError when the scope has no default', async () => {
    stubFetch(() => sseResponse([]))
    await expect(
      runStructured(db, { scope: 'content', tool: translateTool, user: 'Hallo', actorUserId: 'u1' }),
    ).rejects.toBeInstanceOf(AiNotConfiguredError)
    // No provider call was ever made.
    expect(calls.length).toBe(0)
  })
})

describe('runStructured — Anthropic happy path', () => {
  it('resolves the default, forces the tool, and returns validated output + usage', async () => {
    const credentialId = await setAnthropicDefault(db)
    stubFetch(() => sseResponse(anthropicToolStream('translate', { text: 'Hola' })))

    const result = await runStructured(db, {
      scope: 'content',
      tool: translateTool,
      system: 'Translate to Spanish.',
      user: 'Hello',
      actorUserId: 'u1',
    })

    expect(result.output).toEqual({ text: 'Hola' })
    expect(result.usage.promptTokens).toBe(10)
    expect(result.usage.completionTokens).toBe(5)
    expect(result.credentialId).toBe(credentialId)
    expect(result.modelId).toBe('claude-test-model')
    expect(typeof result.costUsd).toBe('number')
  })

  it('sends exactly one tool and forces it via Anthropic tool_choice', async () => {
    await setAnthropicDefault(db)
    stubFetch(() => sseResponse(anthropicToolStream('translate', { text: 'Hola' })))

    await runStructured(db, { scope: 'content', tool: translateTool, user: 'Hello', actorUserId: 'u1' })

    const body = calls[0]!.body!
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'translate' })
    expect(Array.isArray(body.tools)).toBe(true)
    expect((body.tools as unknown[]).length).toBe(1)
    expect((body.tools as { name: string }[])[0]!.name).toBe('translate')
  })

  it('records ai.translate.started and ai.translate.completed audit events', async () => {
    await setAnthropicDefault(db)
    stubFetch(() => sseResponse(anthropicToolStream('translate', { text: 'Hola' })))

    await runStructured(db, { scope: 'content', tool: translateTool, user: 'Hello', actorUserId: 'u1' })

    const events = await listAuditEvents(db)
    const actions = events.map((e) => e.action)
    expect(actions).toContain('ai.translate.started')
    expect(actions).toContain('ai.translate.completed')
  })
})

describe('runStructured — chat/completions family', () => {
  it('returns validated output and forces the named function', async () => {
    await setCompatDefault(db)
    stubFetch((url) => {
      expect(url).toContain('/v1/chat/completions')
      return sseResponse(chatToolStream('translate', { text: 'Hola' }))
    })

    const result = await runStructured(db, {
      scope: 'content',
      tool: translateTool,
      user: 'Hello',
      actorUserId: 'u1',
    })

    expect(result.output).toEqual({ text: 'Hola' })
    expect(result.usage.promptTokens).toBe(8)
    const body = calls[0]!.body!
    expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'translate' } })
  })
})

describe('runStructured — native provider cost', () => {
  it('prefers OpenRouter native costUsd over catalogue pricing for an uncatalogued model', async () => {
    await setOpenRouterDefault(db)
    stubFetch(() => sseResponse(responsesToolStream('translate', { text: 'Hola' }, 0.0042)))

    const result = await runStructured(db, {
      scope: 'content',
      tool: translateTool,
      user: 'Hello',
      actorUserId: 'u1',
    })

    expect(result.output).toEqual({ text: 'Hola' })
    // The pricing catalogue is stubbed empty, so 0.0042 can only be the
    // driver-native cost — catalogue pricing would have recorded 0.
    expect(result.costUsd).toBe(0.0042)
    expect(result.usage.promptTokens).toBe(12)
  })
})

describe('runStructured — validation retry', () => {
  it('retries once with a corrective message when the first output is invalid', async () => {
    await setCompatDefault(db)
    stubFetch((_url, _body, index) =>
      index === 0
        ? sseResponse(chatToolStream('translate', { text: 123 })) // invalid: text must be string
        : sseResponse(chatToolStream('translate', { text: 'Hola' })),
    )

    const result = await runStructured(db, {
      scope: 'content',
      tool: translateTool,
      user: 'Hello',
      actorUserId: 'u1',
    })

    expect(result.output).toEqual({ text: 'Hola' })
    expect(calls.length).toBe(2)
    // The retry request carries a corrective user turn naming the tool.
    const retryBody = JSON.stringify(calls[1]!.body)
    expect(retryBody).toContain('translate')
  })

  it('Anthropic retry merges the corrective turn into one protocol-valid user message', async () => {
    await setAnthropicDefault(db)
    stubFetch((_url, _body, index) =>
      index === 0
        ? sseResponse(anthropicToolStream('translate', { text: 123 })) // invalid: text must be string
        : sseResponse(anthropicToolStream('translate', { text: 'Hola' })),
    )

    const result = await runStructured(db, {
      scope: 'content',
      tool: translateTool,
      user: 'Hello',
      actorUserId: 'u1',
    })

    expect(result.output).toEqual({ text: 'Hola' })
    expect(calls.length).toBe(2)

    // Anthropic requires strictly alternating user/assistant turns and pairs
    // every tool_use with a tool_result. The retry history is [user, user
    // corrective] — mapHistory's pushUserContent MUST merge the two adjacent
    // user turns into ONE message, and no dangling tool_use may appear.
    const retryMessages = calls[1]!.body!.messages as { role: string; content: { type: string; text?: string }[] }[]
    expect(retryMessages.length).toBe(1)
    expect(retryMessages[0]!.role).toBe('user')
    const blockTypes = retryMessages[0]!.content.map((b) => b.type)
    expect(blockTypes).toEqual(['text', 'text'])
    expect(retryMessages[0]!.content[1]!.text).toContain('translate')
  })

  it('throws AiStructuredCallError when still invalid after the retry', async () => {
    await setCompatDefault(db)
    stubFetch(() => sseResponse(chatToolStream('translate', { text: 123 })))

    await expect(
      runStructured(db, { scope: 'content', tool: translateTool, user: 'Hello', actorUserId: 'u1' }),
    ).rejects.toBeInstanceOf(AiStructuredCallError)

    const events = await listAuditEvents(db)
    expect(events.map((e) => e.action)).toContain('ai.translate.failed')
  })
})

describe('runStructured — provider failure', () => {
  it('throws AiStructuredCallError on an HTTP error response', async () => {
    await setCompatDefault(db)
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes('openrouter.ai/api/v1/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response('nope', { status: 500 })
    }) as unknown as typeof fetch

    await expect(
      runStructured(db, { scope: 'content', tool: translateTool, user: 'Hello', actorUserId: 'u1' }),
    ).rejects.toBeInstanceOf(AiStructuredCallError)
  })
})
