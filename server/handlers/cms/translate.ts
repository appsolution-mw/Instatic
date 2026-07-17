/**
 * AI translation endpoint.
 *
 *   POST /admin/api/cms/translate
 *     body: { target: { kind: 'page' | 'row', id }, locale, mode, apply }
 *
 * Runs the one-shot translation engine (`server/ai/translate`) over a page or a
 * content row and returns a `LocaleContentOverride` patch. Two apply modes:
 *
 *   - `apply: 'return'` — respond with the patch; the editor applies it through
 *     its store action so the live workspace stays the source of truth (undoable).
 *     NOTHING is written server-side.
 *   - `apply: 'server'` — merge the patch into the row's `localizations_json`
 *     via the seq-stamped draft-write path (`applyTranslationPatch`), for
 *     headless / no-open-workspace callers (bulk). Draft-only: publish state is
 *     never touched.
 *
 * Gating (both checks required):
 *   1. `ai.tools.write` — translation is the AI MUTATING content (server mode
 *      writes; return mode produces a write the editor applies). This mirrors
 *      the chat endpoint's rule where write tools require `ai.tools.write`,
 *      above the `ai.chat` read floor: a caller granted only `ai.chat` (AI for
 *      ideas, no mutations) cannot trigger translation.
 *   2. Per-target content-write caps, `requireAnyCapability`-style: a `page`
 *      target needs a site-content cap (pages are site content), a `row` target
 *      needs a document-edit cap — mirroring `update_page_content` /
 *      `content_update_document` in the AI tool surface and the HTTP routes
 *      those mirror.
 *
 * The engine's `runStructured` emits the `ai.translate.*` audit events, so this
 * handler does NOT double-audit.
 */
import { Type, type Static } from '@core/utils/typeboxHelpers'
import type { DbClient } from '../../db/client'
import type { CoreCapability } from '../../auth/capabilities'
import { requireCapability, userHasAnyCapability } from '../../auth/authz'
import { badRequest, jsonResponse, readValidatedBody } from '../../http'
import { getDataRow, getDataTable } from '../../repositories/data'
import { getDraftSite } from '../../repositories/site'
import { resolveSiteLocales, LocaleContentOverrideSchema } from '@core/page-tree'
import { pageFromRow } from '@core/data/pageFromRow'
import { translatePage, translateRow, applyTranslationPatch, type TranslateResult } from '../../ai/translate'
import { AiNotConfiguredError, AiStructuredCallError } from '../../ai/structured'
import { hasEditorBridge } from '../../ai/mcp/editorBridge'
import { CMS_API_PREFIX } from './shared'

// Mirrors `update_page_content` (SITE_CONTENT_CAPS in tools/site/writeTools.ts).
const PAGE_WRITE_CAPS: readonly CoreCapability[] = ['site.content.edit', 'site.structure.edit']
// Mirrors `content_update_document` (DOCUMENT_EDIT_CAPS in tools/content/writeTools.ts).
const ROW_WRITE_CAPS: readonly CoreCapability[] = ['content.edit.own', 'content.edit.any', 'content.manage']

const PAGES_TABLE_ID = 'pages'

const TranslateRequestSchema = Type.Object({
  target: Type.Object({
    kind: Type.Union([Type.Literal('page'), Type.Literal('row')]),
    id: Type.String({ minLength: 1 }),
  }),
  locale: Type.String({ minLength: 1 }),
  mode: Type.Union([Type.Literal('missing'), Type.Literal('all')]),
  apply: Type.Union([Type.Literal('return'), Type.Literal('server')]),
})

const TranslateResponseSchema = Type.Object({
  /** True only when server mode actually wrote a non-null patch. */
  applied: Type.Boolean(),
  /** The patch for return mode (editor applies it); null in server mode or when nothing was translated. */
  patch: Type.Union([LocaleContentOverrideSchema, Type.Null()]),
  stats: Type.Object({
    translated: Type.Number(),
    skippedExisting: Type.Number(),
    dropped: Type.Number(),
  }),
  costUsd: Type.Number(),
})

export async function handleTranslateRoutes(req: Request, db: DbClient): Promise<Response | null> {
  const url = new URL(req.url)
  if (url.pathname !== `${CMS_API_PREFIX}/translate`) return null
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 })
  }

  // 1. AI-write floor. `ai.tools.write` is the capability that authorizes the
  //    AI to mutate content — required for both apply modes.
  const user = await requireCapability(req, db, 'ai.tools.write')
  if (user instanceof Response) return user

  const body = await readValidatedBody(req, TranslateRequestSchema)
  if (!body) return badRequest('Invalid request body')

  // 2. Per-target content-write capability.
  const contentCaps = body.target.kind === 'page' ? PAGE_WRITE_CAPS : ROW_WRITE_CAPS
  if (!userHasAnyCapability(user, contentCaps)) {
    return jsonResponse({ error: 'Forbidden' }, { status: 403 })
  }

  // Site settings — needed for locale validation and the engine's prompt.
  const shell = await getDraftSite(db)
  if (!shell) return badRequest('Site is not configured')
  const siteSettings = shell.settings

  // Locale must be a CONFIGURED SECONDARY locale — never the default, never one
  // that isn't in the site's localization settings.
  const locales = resolveSiteLocales(siteSettings)
  const targetLocale = locales.find((l) => l.code === body.locale)
  if (!targetLocale) {
    return badRequest(`Locale "${body.locale}" is not configured for this site`)
  }
  if (targetLocale.isDefault) {
    return badRequest(`Locale "${body.locale}" is the default locale — nothing to translate`)
  }

  // Target must exist.
  const row = await getDataRow(db, body.target.id)
  if (!row) return jsonResponse({ error: 'Translation target not found' }, { status: 404 })

  // Open-workspace guard for headless writes. The live editor workspace is the
  // single source of truth for edits: with live-sync reconciliation not yet
  // built, an open workspace's next save would clobber a server-written
  // translation (the site-document handler's phase-3 comment marks that save as
  // the future live-sync emission point). So when the ACTING user's matching
  // workspace bridge is open (page → site, row → content), reject server apply
  // and direct them to return mode. OTHER users' open workspaces remain a known
  // hazard until live-sync lands — the same hazard every headless write (bulk
  // runs included) shares.
  if (body.apply === 'server') {
    const workspaceScope = body.target.kind === 'page' ? 'site' : 'content'
    if (hasEditorBridge(user.id, workspaceScope)) {
      return jsonResponse(
        {
          error:
            'Your editor workspace is open — apply the translation in the editor ' +
            "(apply: 'return') so your unsaved work is not overwritten.",
          code: 'workspace_open',
        },
        { status: 409 },
      )
    }
  }

  try {
    let result: TranslateResult
    if (body.target.kind === 'page') {
      if (row.tableId !== PAGES_TABLE_ID) {
        return badRequest(`Row "${body.target.id}" is not a page`)
      }
      result = await translatePage(db, {
        page: pageFromRow(row),
        siteSettings,
        targetLocale: body.locale,
        mode: body.mode,
        signal: req.signal,
        actorUserId: user.id,
      })
    } else {
      const table = await getDataTable(db, row.tableId)
      if (!table) return jsonResponse({ error: 'Translation target not found' }, { status: 404 })
      // Structural system tables (pages / components / layouts — system tables
      // that are not editorial post types, the same rule as
      // `isBuiltInValueLocked`) are NOT content rows. Without this guard a
      // caller holding only ROW_WRITE_CAPS could reach a page by declaring its
      // row id as `kind: 'row'`, bypassing the per-kind capability gate above.
      if (table.system && table.kind !== 'postType') {
        return badRequest(
          table.id === PAGES_TABLE_ID
            ? `Row "${body.target.id}" is a page — use target kind "page"`
            : `Rows of the "${table.slug}" system table cannot be translated`,
        )
      }
      result = await translateRow(db, {
        cells: row.cells,
        slug: row.slug,
        localizations: row.localizations,
        fields: table.fields,
        siteSettings,
        targetLocale: body.locale,
        mode: body.mode,
        signal: req.signal,
        actorUserId: user.id,
      })
    }

    // Server mode writes the merged patch; return mode hands it back untouched.
    // A null patch (nothing translated) writes NOWHERE in either mode.
    let applied = false
    if (body.apply === 'server' && result.patch) {
      await applyTranslationPatch(db, {
        kind: body.target.kind,
        row,
        locale: body.locale,
        patch: result.patch,
        actorUserId: user.id,
      })
      applied = true
    }

    const response: Static<typeof TranslateResponseSchema> = {
      applied,
      patch: body.apply === 'return' ? result.patch : null,
      stats: {
        translated: result.translated,
        skippedExisting: result.skippedExisting,
        dropped: result.dropped,
      },
      costUsd: result.costUsd,
    }
    return jsonResponse(response)
  } catch (err) {
    // Actionable, distinguishable envelopes so the UI can route the caller to
    // AI settings vs. offer a retry. `AiNotConfiguredError` carries the
    // operator-facing message; the `code` field is the stable machine key.
    if (err instanceof AiNotConfiguredError) {
      return jsonResponse({ error: err.message, code: 'ai_not_configured' }, { status: err.status })
    }
    if (err instanceof AiStructuredCallError) {
      return jsonResponse({ error: err.message, code: `ai_${err.reason}` }, { status: err.status })
    }
    throw err
  }
}
