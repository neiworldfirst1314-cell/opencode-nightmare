import { buildPersonaDistillInput, getPersona, setPersona } from "../persona.js"
import { appendPref, clearExcerpts, getPrefs, mergePrefs, pendingDistill, recordExcerpt } from "../preferences.js"
import { persistConfigPatch } from "./config.js"
import { sidOf, strArg } from "./contracts.js"
import type { ToolGroup } from "./contracts.js"

export function profileTools(): ToolGroup {
  return {
    // ---- profile lane: persona + preferences (caps refuse with distill hint; before-gate reused, no local budget check) ----
    nightmare_persona_get: {
      description: "Read persona (session override else global).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => getPersona(sidOf(ctx as { sessionID?: string })),
    },
    nightmare_persona_set: {
      description: "Overwrite persona. scope=global (default) writes the all-session shared persona and persists it across reconnects; scope=session writes only this session's override. Over-limit refused (distill first), never truncated.",
      args: {
        type: "object",
        properties: { text: { type: "string" }, scope: { type: "string", enum: ["global", "session"] } },
        required: ["text"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const scope = a.scope === "session" ? "session" : "global"
        const text = strArg(a.text)
        const out = setPersona(text, scope === "session" ? sid : undefined)
        if (scope === "global") {
          await persistConfigPatch({ persona: out }).catch(() => undefined)
        }
        return { persona: out, scope }
      },
    },
    nightmare_prefs_get: {
      description: "Read merged preferences (global + session overlay, session keys win).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => getPrefs(sidOf(ctx as { sessionID?: string })),
    },
    nightmare_prefs_append: {
      description: "Set one preference key for this session (over-limit refused with distill hint).",
      args: {
        type: "object",
        properties: { key: { type: "string" }, value: { type: "string" } },
        required: ["key", "value"],
      },
      execute: async (a, ctx) => appendPref(strArg(a.key), strArg(a.value), sidOf(ctx as { sessionID?: string })),
    },
    nightmare_prefs_merge: {
      description: "Batch merge preferences for this session (per-key dedup, last wins; over-limit refused).",
      args: {
        type: "object",
        properties: { entries: { type: "object" } },
        required: ["entries"],
      },
      execute: async (a, ctx) =>
        mergePrefs((a.entries ?? {}) as Record<string, string>, sidOf(ctx as { sessionID?: string })),
    },
    nightmare_profile_distill: {
      description: "Profile distill: op=collect buffers an excerpt; op=pending returns excerpts+profile for model summary; op=clear drops the buffer after merge.",
      args: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["collect", "pending", "clear"] },
          text: { type: "string" },
        },
        required: ["op"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const op = strArg(a.op)
        if (op === "collect") return { stored: recordExcerpt(sid, strArg(a.text)) }
        if (op === "clear") return { cleared: clearExcerpts(sid) }
        if (op === "pending") return pendingDistill(sid, getPersona(sid))
        // Persona prompt-build helper (model does the summarizing):
        return buildPersonaDistillInput(getPersona(sid), strArg(a.text), sid)
      },
    },
  }
}
