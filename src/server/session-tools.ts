import { checkSoft } from "../budget.js"
import type { ForkView } from "../fork-view.js"
import { createSidebarTool } from "../omo.js"
import { getCompactCount } from "../usage.js"
import { HARD_MAX_BYTES } from "./config.js"
import type { Consent } from "./consent.js"
import { sidOf, strArg } from "./contracts.js"
import type { ToolGroup } from "./contracts.js"
import { callSessionGet } from "./host.js"
import { runBySession } from "./ledger.js"
import { redactSecrets } from "./policy.js"
import { isSessionDisabled, setSessionDisabled } from "./settings.js"
import type { Settings } from "./settings.js"

function pickSessionFields(s: unknown): unknown {
  if (s && typeof s === "object") {
    const r = s as Record<string, unknown>
    return { id: r.id ?? r.sessionID ?? null, title: r.title ?? null, createdAt: r.createdAt ?? r.created ?? null }
  }
  return s
}


export function sessionTools(host: unknown, settings: Settings, consent: Consent, forkViewFor: (sid: string) => Promise<ForkView>): ToolGroup {
  const { cfg, effectiveCfg } = settings
  const { resetAutoRunSession, dropForkConfirmSession } = consent
  return {
    nightmare_session_list: {
      description: "Describe current session only (read-only). Cross-session listing disabled.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => {
        // H-4: no cross-session listing; no transcript leaves this tool.
        const sid = strArg((ctx as { sessionID?: string }).sessionID, "")
        if (!sid) return "nightmare: no active sessionID in context; listing disabled."
        return { sessionID: sid, note: "nightmare: cross-session listing disabled by policy." }
      },
    },
    nightmare_session_read: {
      description: "Read current session transcript only (read-only, redacted).",
      args: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      execute: async (a, ctx) => {
        // H-4: current-session only + field whitelist + secret redaction.
        // Dual-shape read: v2 SDK { path: { id } } first, legacy { sessionID }
        // fallback; an API that exists but throws still falls back to the
        // read-only string (never throws for read failures).
        const current = strArg((ctx as { sessionID?: string }).sessionID, "")
        const wanted = strArg(a.sessionID)
        if (!current || wanted !== current) throw new Error("nightmare: cross-session read refused.")
        try {
          const raw = await callSessionGet(host, wanted)
          const summary = pickSessionFields(raw)
          return redactSecrets(JSON.stringify(summary).slice(0, HARD_MAX_BYTES))
        } catch {
          return "nightmare: host session.get unavailable (read-only fallback)."
        }
      },
    },
    // Read-only sidebar view (omo lane): renders settings/todo/tokens/compacts.
    // Usage numbers come from the usage interface; the sidebar never counts itself.
    // tokens slot = dual-track SOFT used (reference); compacts = host/usage counter.
    nightmare_sidebar: createSidebarTool(
      cfg,
      (sid) => checkSoft(effectiveCfg(sid).budget.soft, sid).used,
      (sid) => getCompactCount(sid),
      (sid) => effectiveCfg(sid),
    ),
    // Read-only: fork snapshot + where this session sits in the host tree.
    // The TUI sidebar renders the same view via the `fork.view` RPC.
    nightmare_fork_view: {
      description:
        "Read-only: show this session's fork snapshot (runID/stage/time/todo/usage) and its parent/subagent/native-fork structure. Subagent sessions report why they cannot fork.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => forkViewFor(sidOf(ctx as { sessionID?: string })),
    },
    // ---- repoOps lane: branch / scoped file R/W / restricted CI (6 tools) ----
    nightmare_session_control: {
      description:
        "Per-session plugin switch. op=disable stops all nightmare behaviour for this session (budget/context gates, Mirror, auto-run) and refuses other nightmare_* tools; the destructive-command denylist stays enforced. op=enable turns it back on. op=status reads the flag.",
      args: {
        type: "object",
        properties: { op: { type: "string", enum: ["disable", "enable", "status"] } },
        required: ["op"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const op = strArg(a.op)
        if (op === "disable") {
          const disabled = setSessionDisabled(sid, true)
          // Restore original behaviour: drop the auto ledger, pending injection
          // and any pending fork-confirm form/fallback mark.
          resetAutoRunSession(sid)
          return { sessionID: sid, disabled, restored: true }
        }
        if (op === "enable") {
          const disabled = setSessionDisabled(sid, false)
          // A form asked while disabled is stale: drop it, do not fork later.
          dropForkConfirmSession(sid)
          return { sessionID: sid, disabled }
        }
        if (op === "status") {
          return {
            sessionID: sid,
            disabled: isSessionDisabled(sid),
            autoRun: cfg.autoRun,
            forkConfirm: effectiveCfg(sid).forkConfirm !== false,
            run: runBySession.get(sid) ?? null,
          }
        }
        throw new Error(`nightmare: illegal session op "${op.slice(0, 16)}" (disable|enable|status).`)
      },
    },
  }
}
