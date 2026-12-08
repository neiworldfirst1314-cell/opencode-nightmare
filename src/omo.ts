// omo (oh-my-opencode-slim) sidebar adapter — thin, read-only, zero runtime deps.
// - No timers, no resident state, no fs/child_process/network.
// - `import type` only from the core entry: no runtime import cycle, no extra deps.
// - Exposes a read-only `nightmare_sidebar` tool definition for the Orchestrator
//   to register in src/index.ts (see docs/SIDEBAR.md wiring snippet).

import type { NightmareConfig } from "./index.js"
import { buildSidebarView } from "./sidebar/panel.js"
import type { SidebarUsageSlots, SidebarView } from "./sidebar/types.js"

export const OMO_SIDEBAR_ID = "nightmare-sidebar" as const
export const OMO_SIDEBAR_TOOL = "nightmare_sidebar" as const

export type { SidebarUsageSlots, SidebarView }

/** Resolve read inputs into slots. Caller supplies `used` + `compactCount`. */
export function toSlots(sessionID: string, used: number, compactCount: number): SidebarUsageSlots {
  return { sessionID, tokensUsed: used, compactCount }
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
 * - execute() performs zero writes: returns SidebarView JSON only.
 */
export function createSidebarTool(
  cfg: NightmareConfig,
  readUsage: (sessionID: string) => number | Promise<number>,
  readCompacts: (sessionID: string) => number | Promise<number>,
): {
  description: string
  args: { type: "object"; properties: Record<string, unknown> }
  execute: (args: Record<string, unknown>) => Promise<SidebarView>
} {
  return {
    description: "Read-only: render the nightmare right-rail view (settings/todo/tokens/compacts). No writes.",
    args: { type: "object", properties: { sessionID: { type: "string" } } },
    execute: async (a) => {
      const sid = typeof a.sessionID === "string" && a.sessionID ? a.sessionID : "default"
      const used = await readUsage(sid)
      const compacts = await readCompacts(sid)
      return getSidebarView(cfg, sid, used, compacts)
    },
  }
}
