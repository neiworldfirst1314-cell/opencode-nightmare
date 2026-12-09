// omo (oh-my-opencode-slim) sidebar adapter — thin, read-only, zero runtime deps.
// - No timers, no resident state, no fs/child_process/network.
// - `import type` only from the core entry: no runtime import cycle, no extra deps.
// - Exposes a read-only `nightmare_sidebar` tool definition for the Orchestrator
//   to register in src/index.ts (see docs/SIDEBAR.md wiring snippet).
//
// Compat (verified read-only against local omo 3.0.5 dist, opencode v2.0.26):
// - This file is NOT an omo `agents.<name>` override block, so the strict
//   `AgentOverrideConfigSchema` (.strict(), no `tools`/`name` keys; `model`
//   only string | [{ id, variant }]) does not apply here. Do not add
//   `tools`/`model: inherit` keys to this adapter; opencode agent files keep
//   `tools` as object-map `{tool: true}` and omit `model` (= inherit session).
// - Orchestrator routing words in this repo use the v2 dialect: `subagent`
//   tool + `agent` param + `sessionID` resume (omo `delegationVocabulary(v2)`;
//   v1 dialect `task` / `subagent_type` / `task_id` is NOT used). Custom
//   `agents.<name>.orchestratorPrompt` overrides, if ever added, must use the
//   v2 words. None are shipped (see docs/COMPAT.md).
// - Honest scope: `nightmare_sidebar.execute()` performs zero writes and
//   returns a `SidebarView` JSON value only. It is NOT omo TUI right-rail
//   native rendering, does not mount/push, is not resident. "Sidebar" in this
//   plugin means that JSON view shape. Collaboration path
//   orchestrator → subagent tool → nightmare_* tool → tool-result conclusion:
//   see docs/COMPAT.md §3.

import type { NightmareConfig } from "./index.js"
import { buildSidebarView } from "./sidebar/panel.js"
import type { SidebarUsageSlots, SidebarView } from "./sidebar/types.js"

export const OMO_SIDEBAR_ID = "nightmare-sidebar" as const
export const OMO_SIDEBAR_TOOL = "nightmare_sidebar" as const

export type { SidebarUsageSlots, SidebarView }

/** Resolve read inputs into slots. Caller supplies `used` + `compactCount`. */
export function toSlots(sessionID: string, used: number, compactCount: number): SidebarUsageSlots {
  return { sessionID, tokensUsed: used, compactCount: compactCount }
}

/** Pure view builder (no IO). Usage numbers must come from the usage interface. */
export function getSidebarView(
  cfg: NightmareConfig,
  sessionID: string,
  used: number,
  compactCount: number,
): SidebarView {
  return buildSidebarView(cfg, toSlots(sessionID, used, compactCount))
}

/**
 * Read-only tool definition factory for registration in src/index.ts.
 * - `readUsage(sessionID)` must delegate to the usage interface
 *   (e.g. `checkBudget(cfg, sid).used`), never estimate locally.
 * - `readCompacts(sessionID)` must delegate to the host/usage compact counter.
 * - execute() performs zero writes: returns SidebarView JSON only (not native
 *   omo right-rail rendering; see header + docs/COMPAT.md).
 */
export function createSidebarTool(
  cfg: NightmareConfig,
  readUsage: (sessionID: string) => number | Promise<number>,
  readCompacts: (sessionID: string) => number | Promise<number>,
  /** Optional per-session effective config (session overrides); global cfg fallback. */
  readConfig?: (sessionID: string) => NightmareConfig,
): {
  description: string
  args: { type: "object"; properties: Record<string, unknown> }
  execute: (args: Record<string, unknown>) => Promise<SidebarView>
} {
  return {
    description: "Read-only: render the nightmare JSON view (settings/todo/tokens/compacts). No writes; not native omo right-rail rendering.",
    args: { type: "object", properties: { sessionID: { type: "string" } } },
    execute: async (a) => {
      const sid = typeof a.sessionID === "string" && a.sessionID ? a.sessionID : "default"
      const used = await readUsage(sid)
      const compacts = await readCompacts(sid)
      return getSidebarView(readConfig ? readConfig(sid) : cfg, sid, used, compacts)
    },
  }
}
