import type { DbClient } from '../db/client'
import type { Static, TSchema } from '@sinclair/typebox'
import { clientIp, originAllowed } from '../auth/security'
import { resolveSiteLocales } from '@core/page-tree'
import { matchDomainLocale, parseCanonicalSite } from '../publish/localeRouting'
import { peekLatestSnapshotForVersion } from '../publish/publishedSnapshotCache'
import { getPublishVersion } from '../publish/publishState'
import {
  RequestBodyTooLargeError,
  badRequest,
  jsonResponse,
  methodNotAllowed,
  payloadTooLarge,
  readValidatedBody,
} from '../http'
import { createDataRow, getDataTable } from '../repositories/data'
import { getLatestPublishedSiteSnapshot } from '../repositories/publish'
import {
  PublicFormChallengeBodySchema,
  PublicFormSubmitBodySchema,
  derivePageFormSnapshots,
  isFormSubmissionTargetTable,
  validateFormSubmission,
  type PublishedFormSnapshot,
} from '@core/forms'
import {
  issuePublicFormChallenge,
  verifyPublicFormPageToken,
  verifyAndConsumePublicFormChallenge,
} from './challenge'
import {
  publicFormChallengePerFormRateLimit,
  publicFormChallengePerIpRateLimit,
  publicFormPerFormRateLimit,
  publicFormPerIpRateLimit,
} from './rateLimit'

type PublicFormRoute = 'challenge' | 'submit'

const PUBLIC_FORM_CHALLENGE_MAX_BODY_BYTES = 8 * 1024
const PUBLIC_FORM_SUBMIT_MAX_BODY_BYTES = 1024 * 1024

export async function handlePublicFormRequest(
  req: Request,
  db: DbClient,
  url: URL,
): Promise<Response | null> {
  const route = publicFormRoute(url.pathname)
  if (!route) return null
  if (req.method !== 'POST') return methodNotAllowed()
  if (!publicFormOriginAllowed(req)) {
    return jsonResponse({ error: 'Form submissions must come from this site.' }, { status: 403 })
  }
  if (route === 'challenge') return handleChallenge(req, db)
  return handleSubmit(req, db)
}

async function handleChallenge(req: Request, db: DbClient): Promise<Response> {
  const parsed = await readPublicFormBody(
    req,
    PublicFormChallengeBodySchema,
    PUBLIC_FORM_CHALLENGE_MAX_BODY_BYTES,
    'Invalid form challenge payload',
  )
  if (parsed instanceof Response) return parsed
  const body = parsed

  const ipKey = clientIp(req) ?? 'unknown'
  const ipDecision = publicFormChallengePerIpRateLimit.consume(ipKey)
  if (!ipDecision.ok) return rateLimited(ipDecision.retryAfterMs)
  const formDecision = publicFormChallengePerFormRateLimit.consume(`${ipKey}|${body.formId}`)
  if (!formDecision.ok) return rateLimited(formDecision.retryAfterMs)

  const snapshot = await findPublishedFormSnapshot(db, body.pageId, body.formId)
  if (!snapshot) return jsonResponse({ error: 'Form not found' }, { status: 404 })
  if (!verifyPublicFormPageToken(body)) {
    return jsonResponse({ error: 'Invalid form page token' }, { status: 403 })
  }
  const challenge = issuePublicFormChallenge({ pageId: snapshot.pageId, formId: snapshot.formId })
  return jsonResponse({
    token: challenge.token,
    challenge: challenge.challenge,
    expiresAt: new Date(challenge.expiresAt).toISOString(),
  })
}

async function handleSubmit(req: Request, db: DbClient): Promise<Response> {
  const parsed = await readPublicFormBody(
    req,
    PublicFormSubmitBodySchema,
    PUBLIC_FORM_SUBMIT_MAX_BODY_BYTES,
    'Invalid form submission payload',
  )
  if (parsed instanceof Response) return parsed
  const body = parsed

  const ipKey = clientIp(req) ?? 'unknown'
  const ipDecision = publicFormPerIpRateLimit.consume(ipKey)
  if (!ipDecision.ok) return rateLimited(ipDecision.retryAfterMs)
  const formDecision = publicFormPerFormRateLimit.consume(`${ipKey}|${body.formId}`)
  if (!formDecision.ok) return rateLimited(formDecision.retryAfterMs)

  const challenge = verifyAndConsumePublicFormChallenge({
    pageId: body.pageId,
    formId: body.formId,
    challenge: body.challenge,
    token: body.token,
  })
  if (!challenge) return badRequest('Invalid or expired form challenge')

  const snapshot = await findPublishedFormSnapshot(db, body.pageId, body.formId)
  if (!snapshot) return jsonResponse({ error: 'Form not found' }, { status: 404 })

  const elapsedMs = Date.now() - challenge.issuedAt
  if (snapshot.minSubmitSeconds > 0 && elapsedMs < snapshot.minSubmitSeconds * 1000) {
    return badRequest('Form submitted too quickly')
  }

  const values = { ...body.values }
  const honeypotValue = values[snapshot.honeypotName]
  delete values[snapshot.honeypotName]
  if (honeypotValue !== undefined && String(honeypotValue).trim() !== '') {
    return badRequest('Invalid form submission')
  }

  const table = await getDataTable(db, snapshot.targetTableId)
  if (!table || !isFormSubmissionTargetTable(table)) {
    return jsonResponse({ error: 'Form target not found' }, { status: 404 })
  }

  const validation = validateFormSubmission({
    table,
    controls: snapshot.controls,
    values,
  })
  if (!validation.ok) {
    return jsonResponse({ error: 'Invalid form values', errors: validation.errors }, { status: 400 })
  }

  const row = await createDataRow(db, {
    tableId: table.id,
    cells: validation.cells,
    slug: '',
  })
  return jsonResponse({ ok: true, rowId: row.id })
}

async function readPublicFormBody<T extends TSchema>(
  req: Request,
  schema: T,
  maxBytes: number,
  invalidMessage: string,
): Promise<Static<T> | Response> {
  try {
    const body = await readValidatedBody(req, schema, { maxBytes })
    return body ?? badRequest(invalidMessage)
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return payloadTooLarge('Form payload is too large.')
    }
    throw err
  }
}

async function findPublishedFormSnapshot(
  db: DbClient,
  pageId: string,
  formId: string,
): Promise<PublishedFormSnapshot | null> {
  const snapshot = await getLatestPublishedSiteSnapshot(db)
  const page = snapshot?.site.pages.find((candidate) => candidate.id === pageId)
  if (!page) return null
  return derivePageFormSnapshots(page).find((candidate) => candidate.formId === formId) ?? null
}

function publicFormRoute(pathname: string): PublicFormRoute | null {
  if (pathname === '/_instatic/form/challenge') return 'challenge'
  if (pathname === '/_instatic/form/submit') return 'submit'
  if (pathname.startsWith('/_instatic/form/')) return 'submit'
  return null
}

function publicFormOriginAllowed(req: Request): boolean {
  // Public form posts always come from a browser, so a missing Origin is
  // rejected here (stricter than the admin check, which tolerates curl/SSR).
  const rawOrigin = req.headers.get('origin')
  if (!rawOrigin) return false
  // A foreign-site fetch-metadata signal rejects regardless of which origin
  // allowance path we take below — apply it up front.
  const fetchSite = req.headers.get('sec-fetch-site')
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  // Same CSRF origin check as the admin/AI handlers — honours the full
  // configured public-origin allowlist (platform + custom domain).
  if (originAllowed(req)) return true
  // A form published on a locale's own domain (example.fr) POSTs same-origin
  // from that host, so its Origin is neither the platform nor the custom domain
  // in the env allowlist. Accept it iff the host is a configured PUBLISHED
  // locale domain. This ONLY widens the public-form gate — the admin/AI
  // `originAllowed` path above is unchanged (locale domains never host admin).
  return originMatchesPublishedLocaleDomain(rawOrigin)
}

/**
 * True when `rawOrigin` targets a configured, published locale domain in the
 * current published settings — read DB-free from the publish-version-memoized
 * snapshot (`peekLatestSnapshotForVersion`, warmed at boot/publish by P4-2), so
 * this adds no per-request query.
 *
 * Cold memo → `undefined` → env allowlist only (the caller already ran it):
 * a transient form 403 in the window right after a restart, before the boot
 * warm lands. Scheme rule: when `siteUrl` is set and parseable the Origin's
 * scheme must equal the canonical site's (no per-locale scheme override yet);
 * when `siteUrl` is unset we accept http or https — a domain locale without a
 * `siteUrl` can't compose absolute canonical URLs anyway, so matching a scheme
 * against nothing would only reject a legitimately-served host. Host matching is
 * delegated to `matchDomainLocale`, the same helper the public router resolves
 * with, so the gate accepts exactly the hosts the router serves as that locale.
 */
function originMatchesPublishedLocaleDomain(rawOrigin: string): boolean {
  let originUrl: URL
  try {
    originUrl = new URL(rawOrigin)
  } catch {
    return false
  }
  const snapshot = peekLatestSnapshotForVersion(getPublishVersion())
  if (!snapshot) return false
  const settings = snapshot.site.settings
  const locale = matchDomainLocale(originUrl.host, resolveSiteLocales(settings))
  if (!locale) return false
  const canonical = parseCanonicalSite(settings.siteUrl)
  if (canonical) return originUrl.protocol === canonical.scheme
  return originUrl.protocol === 'https:' || originUrl.protocol === 'http:'
}

function rateLimited(retryAfterMs: number): Response {
  return jsonResponse(
    { error: 'Too many form submissions. Try again later.' },
    {
      status: 429,
      headers: { 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) },
    },
  )
}
