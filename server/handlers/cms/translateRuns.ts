/**
 * Bulk AI-translation run endpoints.
 *
 *   POST /admin/api/cms/translate/runs            body: { locale, mode }
 *   GET  /admin/api/cms/translate/runs?locale=xx
 *   POST /admin/api/cms/translate/runs/:id/cancel
 *
 * A run is a "translate the whole site into locale X" job, processed in the
 * background by the leader-locked scheduler (`server/ai/translate/bulkRunner.ts`).
 * These endpoints START a run, READ its progress, and CANCEL it — the actual
 * translation happens on the scheduler tick, never in the request.
 *
 * Gating (start + cancel):
 *   1. `ai.tools.write` — the AI-mutation floor, same as the per-target
 *      translate endpoint.
 *   2. BOTH content-write cap families — a bulk run touches pages AND content
 *      rows, so the caller must be authorized for both surfaces (a page-content
 *      cap AND a row-content cap), unlike the per-target endpoint which checks
 *      only the one surface its single target belongs to.
 * GET (read-only progress) requires only the `ai.tools.write` floor.
 *
 * Draft-only, headless: see `bulkRunner.ts` for the open-workspace hazard note.
 */
import { nanoid } from 'nanoid'
import { Type, type Static } from '@core/utils/typeboxHelpers'
import type { DbClient } from '../../db/client'
import { requireCapability, userHasAnyCapability } from '../../auth/authz'
import { badRequest, jsonResponse, readValidatedBody } from '../../http'
import { getDraftSite } from '../../repositories/site'
import { resolveSiteLocales } from '@core/page-tree'
import {
  PAGE_WRITE_CAPS,
  ROW_WRITE_CAPS,
  countPendingTranslationItems,
} from '../../ai/translate'
import {
  cancelRun,
  createTranslationRun,
  finalizeRun,
  getActiveRunForLocale,
  getTranslationRun,
  listRecentRunsForLocale,
  type TranslationRun,
} from '../../repositories/translationRuns'
import { CMS_API_PREFIX } from './shared'

const RUNS_PATH = `${CMS_API_PREFIX}/translate/runs`

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const CreateRunRequestSchema = Type.Object({
  locale: Type.String({ minLength: 1 }),
  mode: Type.Union([Type.Literal('missing'), Type.Literal('all')]),
})

const TranslationRunSchema = Type.Object({
  id: Type.String(),
  locale: Type.String(),
  mode: Type.Union([Type.Literal('missing'), Type.Literal('all')]),
  status: Type.Union([
    Type.Literal('running'),
    Type.Literal('completed'),
    Type.Literal('failed'),
    Type.Literal('cancelled'),
  ]),
  total: Type.Number(),
  done: Type.Number(),
  failed: Type.Number(),
  error: Type.Union([Type.String(), Type.Null()]),
  createdByUserId: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  finishedAt: Type.Union([Type.String(), Type.Null()]),
})

const RunsListResponseSchema = Type.Object({
  /** The most recent run for the locale (running or terminal), or null. */
  latest: Type.Union([TranslationRunSchema, Type.Null()]),
  /** Recent runs, newest first. */
  recent: Type.Array(TranslationRunSchema),
})

function runView(run: TranslationRun): Static<typeof TranslationRunSchema> {
  return run
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export async function handleTranslateRunRoutes(req: Request, db: DbClient): Promise<Response | null> {
  const url = new URL(req.url)
  const path = url.pathname

  if (path === RUNS_PATH) {
    if (req.method === 'POST') return createRun(req, db)
    if (req.method === 'GET') return listRuns(req, db, url)
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 })
  }

  // /translate/runs/:id/cancel
  if (path.startsWith(`${RUNS_PATH}/`)) {
    const rest = path.slice(RUNS_PATH.length + 1)
    const cancelMatch = rest.match(/^([^/]+)\/cancel$/)
    if (cancelMatch) {
      if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, { status: 405 })
      return cancelRunRoute(req, db, decodeURIComponent(cancelMatch[1]!))
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// POST /translate/runs — start a run
// ---------------------------------------------------------------------------

async function createRun(req: Request, db: DbClient): Promise<Response> {
  const user = await requireCapability(req, db, 'ai.tools.write')
  if (user instanceof Response) return user
  // A bulk run mutates BOTH pages and content rows — require both cap families.
  if (!userHasAnyCapability(user, PAGE_WRITE_CAPS) || !userHasAnyCapability(user, ROW_WRITE_CAPS)) {
    return jsonResponse({ error: 'Forbidden' }, { status: 403 })
  }

  const body = await readValidatedBody(req, CreateRunRequestSchema)
  if (!body) return badRequest('Invalid request body')

  const shell = await getDraftSite(db)
  if (!shell) return badRequest('Site is not configured')
  const siteSettings = shell.settings

  const locales = resolveSiteLocales(siteSettings)
  const targetLocale = locales.find((l) => l.code === body.locale)
  if (!targetLocale) return badRequest(`Locale "${body.locale}" is not configured for this site`)
  if (targetLocale.isDefault) {
    return badRequest(`Locale "${body.locale}" is the default locale — nothing to translate`)
  }

  // One active run per locale — fast pre-check for the friendly common case.
  const runInProgress = (): Response =>
    jsonResponse(
      { error: `A translation run for "${body.locale}" is already in progress`, code: 'run_in_progress' },
      { status: 409 },
    )
  const active = await getActiveRunForLocale(db, body.locale)
  if (active) return runInProgress()

  const total = await countPendingTranslationItems(db, body.locale, body.mode)
  const created = await createTranslationRun(db, {
    id: nanoid(),
    locale: body.locale,
    mode: body.mode,
    total,
    createdByUserId: user.id,
  })
  // Two starts racing past the pre-check: the partial unique index rejects the
  // second insert and the repository reports the lost race as null — same 409
  // as the sequential path, never a 500.
  if (!created) return runInProgress()

  // Nothing to translate — settle immediately so the UI shows a clean result
  // instead of a run the scheduler must tick once to complete.
  if (total === 0) {
    await finalizeRun(db, created.id, { status: 'completed', done: 0, failed: 0, error: null })
  }

  const run = (await getTranslationRun(db, created.id)) ?? created
  return jsonResponse(runView(run), { status: 201 })
}

// ---------------------------------------------------------------------------
// GET /translate/runs?locale=xx — progress + recent history
// ---------------------------------------------------------------------------

async function listRuns(req: Request, db: DbClient, url: URL): Promise<Response> {
  const user = await requireCapability(req, db, 'ai.tools.write')
  if (user instanceof Response) return user

  const locale = url.searchParams.get('locale')
  if (!locale) return badRequest('Missing "locale" query parameter')

  const recent = await listRecentRunsForLocale(db, locale, 10)
  const response: Static<typeof RunsListResponseSchema> = {
    latest: recent[0] ? runView(recent[0]) : null,
    recent: recent.map(runView),
  }
  return jsonResponse(response)
}

// ---------------------------------------------------------------------------
// POST /translate/runs/:id/cancel
// ---------------------------------------------------------------------------

async function cancelRunRoute(req: Request, db: DbClient, id: string): Promise<Response> {
  const user = await requireCapability(req, db, 'ai.tools.write')
  if (user instanceof Response) return user
  if (!userHasAnyCapability(user, PAGE_WRITE_CAPS) || !userHasAnyCapability(user, ROW_WRITE_CAPS)) {
    return jsonResponse({ error: 'Forbidden' }, { status: 403 })
  }

  const existing = await getTranslationRun(db, id)
  if (!existing) return jsonResponse({ error: 'Translation run not found' }, { status: 404 })

  await cancelRun(db, id)
  const run = (await getTranslationRun(db, id)) ?? existing
  return jsonResponse(runView(run))
}
