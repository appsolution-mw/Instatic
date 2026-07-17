/**
 * Canonical client-side HTTP + JSON client for the admin app.
 *
 * Every browser→server call in `src/` funnels through `apiRequest` (or, for
 * code that already holds a `Response`, through `readEnvelope`). This is the
 * ONE place that:
 *
 *   - sets `credentials: 'include'` by default,
 *   - serializes a JSON body + `Content-Type` header (FormData passes through),
 *   - on a non-OK response, reads the server `{ error }` envelope via
 *     `responseErrorMessage` and throws a single typed {@link ApiError}
 *     carrying the HTTP status,
 *   - validates the success body against a TypeBox schema (constraint #272 —
 *     every untyped boundary is validated before reaching React state).
 *
 * Cancellation is uniform: an aborted request rejects with the underlying
 * `AbortError`; callers detect it with {@link isAbortError} instead of
 * hand-rolling `(err as Error).name === 'AbortError'` at each call site.
 *
 * This module is the generic transport layer — it depends on nothing in
 * `@core/persistence`. The persistence layer (and everything else) depends on
 * it, never the reverse.
 */

import type { TSchema, Static } from '@sinclair/typebox'
import { Type } from '@core/utils/typeboxHelpers'
import { parseJsonResponse } from '@core/utils/jsonValidate'

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * Error envelope returned by every CMS / AI endpoint on failure. Validated
 * (loosely — `error` is optional and extra keys are allowed) so a non-JSON or
 * differently-shaped body falls through to the text/fallback branches in
 * {@link responseErrorMessage} instead of throwing. `code` is the optional
 * stable machine key some endpoints add alongside `error` (e.g.
 * `ai_not_configured`) so a caller can distinguish failure reasons without
 * matching on the human-readable message.
 */
const ErrorEnvelopeSchema = Type.Object(
  { error: Type.Optional(Type.Unknown()), code: Type.Optional(Type.String()) },
  { additionalProperties: true },
)

/**
 * The single error type thrown for every failed HTTP call. Carries the HTTP
 * status so UI can branch on it (e.g. 403 → "no access", 404 → "not found"),
 * plus the optional `code` from the `{ error, code }` envelope for endpoints
 * that need a finer-grained, stable distinction than status alone (e.g.
 * `ai_not_configured` vs. a generic 400 validation error).
 */
export class ApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/** True for an aborted fetch (user cancellation / superseded request). */
export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

/**
 * Best-effort message + code for a failed `Response`. Prefers the server
 * `{ error, code }` envelope, then the raw response text (no code), then
 * `fallback`. Uses `res.clone()` so the body can still be read again by the
 * caller. The shared internal used by {@link responseErrorMessage} and every
 * {@link ApiError}-throwing site so the two never drift.
 */
async function resolveErrorEnvelope(
  res: Response,
  fallback: string,
): Promise<{ message: string; code?: string }> {
  try {
    const body = await parseJsonResponse(res.clone(), ErrorEnvelopeSchema)
    const code = typeof body.code === 'string' && body.code.trim() ? body.code : undefined
    if (typeof body.error === 'string' && body.error.trim()) return { message: body.error, code }
    if (code) return { message: fallback, code }
  } catch {
    // Not a JSON error envelope — fall through to text.
  }

  try {
    const text = await res.text()
    if (text.trim()) return { message: text.trim() }
  } catch {
    // Body unreadable — fall through to fallback.
  }

  return { message: fallback }
}

/**
 * Best-effort human-readable message for a failed `Response`. Prefers the
 * server `{ error }` envelope, then the raw response text, then `fallback`.
 * Uses `res.clone()` so the body can still be read again by the caller.
 */
export async function responseErrorMessage(res: Response, fallback: string): Promise<string> {
  return (await resolveErrorEnvelope(res, fallback)).message
}

/**
 * Throw {@link ApiError} if a `Response` is not OK, otherwise return. The
 * no-body counterpart to {@link readEnvelope} — for persistence calls that
 * perform their own `fetch` and either return void or parse the body
 * separately afterwards.
 */
export async function assertOk(res: Response, fallback: string): Promise<void> {
  if (!res.ok) {
    const { message, code } = await resolveErrorEnvelope(res, fallback)
    throw new ApiError(message, res.status, code)
  }
}

/**
 * Validate an already-fetched `Response`. Throws {@link ApiError} on a non-OK
 * status (message from {@link responseErrorMessage}), otherwise validates the
 * body against `schema`. For the persistence layer, which performs its own
 * `fetch` (with an injectable `fetchImpl`) and then hands the response here.
 */
export async function readEnvelope<T extends TSchema>(
  res: Response,
  schema: T,
  fallback: string,
): Promise<Static<T>> {
  if (!res.ok) {
    const { message, code } = await resolveErrorEnvelope(res, fallback)
    throw new ApiError(message, res.status, code)
  }
  return parseJsonResponse(res, schema)
}

interface ApiRequestOptions<S extends TSchema = TSchema> {
  method?: string
  /**
   * Request body. A `FormData` value is sent as-is; anything else is
   * `JSON.stringify`-ed with a `Content-Type: application/json` header.
   */
  body?: unknown
  /** TypeBox schema to validate the success body against. Omit for no-content responses. */
  schema?: S
  /** Query params appended to `path`. `undefined` values are skipped. */
  query?: Record<string, string | number | boolean | undefined>
  signal?: AbortSignal | null
  headers?: Record<string, string>
  /** Defaults to `'include'`. */
  credentials?: RequestCredentials
  /** Message used when the server provides no error envelope/text. */
  fallbackMessage?: string
  /** Injectable fetch — test seam only; defaults to the global `fetch`. */
  fetchImpl?: FetchLike
}

function buildUrl(path: string, query?: ApiRequestOptions['query']): string {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value))
  }
  const qs = params.toString()
  if (!qs) return path
  return path.includes('?') ? `${path}&${qs}` : `${path}?${qs}`
}

// Overloads: with a schema the call resolves to the validated value; without
// one it resolves to void (no-content / fire-and-forget mutations).
export async function apiRequest<S extends TSchema>(
  path: string,
  options: ApiRequestOptions<S> & { schema: S },
): Promise<Static<S>>
export async function apiRequest(path: string, options?: ApiRequestOptions): Promise<void>
export async function apiRequest<S extends TSchema>(
  path: string,
  options: ApiRequestOptions<S> = {},
): Promise<Static<S> | void> {
  const res = await requestResponse(path, options)
  if (!options.schema) return
  return parseJsonResponse(res, options.schema)
}

/**
 * Fetch a binary response through the same authenticated/error-normalized
 * transport as {@link apiRequest}. Binary bodies have no TypeBox shape to
 * validate; callers remain responsible for checking the returned MIME type
 * before treating the bytes as a specific file kind.
 */
export async function apiBlobRequest(
  path: string,
  options: Omit<ApiRequestOptions, 'schema'> = {},
): Promise<Blob> {
  const res = await requestResponse(path, options)
  return res.blob()
}

async function requestResponse(
  path: string,
  options: Omit<ApiRequestOptions, 'schema'> | ApiRequestOptions,
): Promise<Response> {
  const {
    method = 'GET',
    body,
    query,
    signal,
    headers,
    credentials = 'include',
    fallbackMessage,
    fetchImpl = globalThis.fetch.bind(globalThis),
  } = options

  const init: RequestInit = { method, credentials }
  if (signal) init.signal = signal

  const finalHeaders: Record<string, string> = { ...headers }
  if (body !== undefined) {
    if (body instanceof FormData) {
      init.body = body
    } else {
      init.body = JSON.stringify(body)
      finalHeaders['Content-Type'] ??= 'application/json'
    }
  }
  if (Object.keys(finalHeaders).length > 0) init.headers = finalHeaders

  const res = await fetchImpl(buildUrl(path, query), init)

  if (!res.ok) {
    const { message, code } = await resolveErrorEnvelope(res, fallbackMessage ?? `Request failed: ${res.status}`)
    throw new ApiError(message, res.status, code)
  }
  return res
}
