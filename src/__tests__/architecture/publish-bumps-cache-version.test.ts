/**
 * Architecture gate: every publish/unpublish entry point bumps the publish
 * version — either the bare `bumpPublishVersion()` (publishes, which already
 * hold the publish lock and re-warm the snapshot memo themselves) or
 * `bumpPublishVersionSerialized(db)` (retractions outside a publish:
 * unpublish, soft-delete, table move — the `db` threads through so the
 * serialized bump can re-warm the snapshot memo, closing the wrong-language
 * window on fully-static sites) — and imports it from its sanctioned module:
 * `publishState` for the bare bump, `publishedSnapshotCache` for the
 * serialized bump-and-rewarm.
 *
 * Covered files:
 *   - server/publish/publishSite.ts             (publishDraftSite)
 *   - server/publish/publishRow.ts              (publishDataRow)
 *   - server/repositories/data/rows/mutations.ts (updateDataRowStatus — unpublish;
 *                                                 updateDataRowTable — route move)
 *
 * A simple text scan is sufficient — no AST parsing needed. The check matches
 * the pattern used by other architecture tests in this directory.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../../..')

function read(relative: string): string {
  return readFileSync(join(ROOT, relative), 'utf-8')
}

/**
 * The relative import path from `file` to the module its bump comes from.
 * Asserted so that moving either module would break this gate.
 */
const EXPECTED_IMPORT_PATHS: Record<string, string> = {
  'server/publish/publishSite.ts': "'./publishState'",
  'server/publish/publishRow.ts': "'./publishState'",
  'server/repositories/data/rows/mutations.ts': "'../../../publish/publishedSnapshotCache'",
}

const FILES_UNDER_TEST = Object.keys(EXPECTED_IMPORT_PATHS)

describe('publish-bumps-cache-version', () => {
  for (const file of FILES_UNDER_TEST) {
    it(`${file} bumps the publish version`, () => {
      const src = read(file)
      const bumps =
        src.includes('bumpPublishVersion()') ||
        src.includes('bumpPublishVersionSerialized(db)')
      expect(bumps).toBe(true)
    })

    it(`${file} imports bumpPublishVersion from its sanctioned module`, () => {
      const src = read(file)
      const expectedPath = EXPECTED_IMPORT_PATHS[file]
      // The import must name the sanctioned module as the source and include
      // bumpPublishVersion (the Serialized variant matches by prefix).
      const hasImport =
        src.includes(`from ${expectedPath}`) &&
        src.includes('bumpPublishVersion')
      expect(hasImport).toBe(true)
    })
  }
})
