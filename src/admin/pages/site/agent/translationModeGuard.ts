/**
 * Translation-mode guard for the AI write-tool executor (I4).
 *
 * While the editor is in translation mode (a secondary locale is active), every
 * write tool either no-ops (structural gate) or redirects into the locale
 * overlay (props) yet still returns `aiToolOk()` — so the agent would believe it
 * had edited the primary document. This guard blocks every non-read tool with an
 * actionable error. It is the single chokepoint for both the in-editor agent and
 * the MCP workspace bridge (both dispatch through `executeAgentTool`).
 */

import { aiToolError, type AiToolOutput } from '@core/ai'
import { activeSecondaryLocale } from '@site/store/slices/site/localeGate'
import type { EditorStore } from '@site/store/types'

/**
 * Tools safe to run in translation mode: pure reads + snapshots. Fail-safe — any
 * tool NOT listed here is blocked while a secondary locale is active, so a new
 * write tool defaults to blocked rather than silently misbehaving.
 */
const TRANSLATION_MODE_READ_ONLY_TOOLS = new Set<string>([
  'site_get_node_html',
  'site_read_document',
  'site_open_document',
  'site_list_code_assets',
  'site_read_code_asset',
  'site_inspect_code_runtime',
  'site_render_snapshot',
])

/**
 * An error result when `toolName` is a write tool and the editor is in
 * translation mode, or `null` when the tool may proceed (a read, or primary
 * mode).
 */
export function translationModeToolBlock(
  toolName: string,
  store: EditorStore,
): AiToolOutput | null {
  if (TRANSLATION_MODE_READ_ONLY_TOOLS.has(toolName)) return null
  if (activeSecondaryLocale(store) === null) return null
  return aiToolError(
    'The editor is in translation mode — switch to the primary language to let the agent edit content.',
  )
}
