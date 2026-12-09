# PROFILE — persona + preferences memory (data layer)

Scope: `src/persona.ts` (persona), `src/preferences.ts` (prefs + excerpt
collector). Pure in-memory data layer — no timers, no IO, no model calls,
zero runtime deps, no persistence (restart clears). 4G low-memory: session
maps capped at 50 LRU each.

## Model

- **Persona** (`MAX_PERSONA_CHARS = 10_000`): user-defined daily-chat tone &
  identity. One global text + per-session override layer. `getPersona(sid?)`
  returns the override when set, else the global. `setPersona(text, sid?)`
  without `sid` writes global, with `sid` writes that session's overlay only.
  The **global** text is shared by every session, persisted to
  `nightmare.config.json` (`persona`) and re-seeded on startup, so a reconnect
  never forgets it. `nightmare_persona_set` defaults to `scope:"global"`; pass
  `scope:"session"` for a per-session override.
- **Preferences** (`MAX_PREFS_CHARS = 15_000` serialized): taste/work habits
  as `Record<key, value>`. One global + per-session overlay; `getPrefs(sid?)`
  merges (session keys win). `appendPref(k, v, sid?)` sets one key,
  `mergePrefs(entries, sid?)` batch-merges with per-key dedup (last wins).
- **Cap policy (both)**: over-limit writes THROW and write nothing — never
  truncated. Error text carries the distill hint (`*_DISTILL_HINT`).
  Single pref values are additionally capped at 2000 chars.
- **Auto-update**: `recordExcerpt(sid, text)` buffers dialogue fragments (per
  session latest 20, each head-kept to 500 chars, LRU). `pendingDistill(sid,
  currentPersona)` returns `{ excerpts, currentPersona, currentPrefs, hint }`
  for the MODEL to summarize; the model then writes back via merge/set and
  calls `clearExcerpts(sid)`. This module never calls a model.
- **Distill helper**: `buildPersonaDistillInput(oldText, newPoints, sid?,
  maxChars)` splices old + new into a prompt (old head-truncated to fit) with
  `baseRevision` for conclusion binding. Compression itself is done by the model.

## Orchestrator wiring snippet (merge into `src/index.ts`, imports `*.js`)

```ts
import { getPersona, setPersona, buildPersonaDistillInput } from "./persona.js"
import {
  getPrefs, appendPref, mergePrefs,
  recordExcerpt, pendingDistill, clearExcerpts,
} from "./preferences.js"

// inside tools: Record<string, ToolDef> { ... }
nightmare_persona_get: {
  description: "Read persona (session override else global).",
  args: { type: "object", properties: {} },
  execute: async (_a, ctx) => getPersona(sidOf(ctx as { sessionID?: string })),
},
nightmare_persona_set: {
  description: "Overwrite persona (global when no session scope; over-limit refused, distill first).",
  args: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  execute: async (a, ctx) => setPersona(strArg(a.text), sidOf(ctx as { sessionID?: string })),
},
nightmare_prefs_get: {
  description: "Read merged preferences (global + session overlay).",
  args: { type: "object", properties: {} },
  execute: async (_a, ctx) => getPrefs(sidOf(ctx as { sessionID?: string })),
},
nightmare_prefs_append: {
  description: "Set one preference key (over-limit refused, distill first).",
  args: { type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"] },
  execute: async (a, ctx) => appendPref(strArg(a.key), strArg(a.value), sidOf(ctx as { sessionID?: string })),
},
nightmare_prefs_merge: {
  description: "Batch merge preferences (per-key dedup, last wins).",
  args: { type: "object", properties: { entries: { type: "object" } }, required: ["entries"] },
  execute: async (a, ctx) => mergePrefs((a.entries ?? {}) as Record<string, string>, sidOf(ctx as { sessionID?: string })),
},
nightmare_profile_distill: {
  description: "Profile distill: op=collect buffers an excerpt; op=pending returns excerpts+profile for model summary; op=clear drops the buffer after merge.",
  args: { type: "object", properties: { op: { type: "string", enum: ["collect", "pending", "clear"] }, text: { type: "string" } }, required: ["op"] },
  execute: async (a, ctx) => {
    const sid = sidOf(ctx as { sessionID?: string })
    const op = strArg(a.op)
    if (op === "collect") return { stored: recordExcerpt(sid, strArg(a.text)) }
    if (op === "clear") return { cleared: clearExcerpts(sid) }
    if (op === "pending") return pendingDistill(sid, getPersona(sid))
    // prompt-build helper for persona compression (model does the summarizing):
    return buildPersonaDistillInput(getPersona(sid), strArg(a.text), sid)
  },
},
```

Notes for the merger: reuse existing `sidOf`/`strArg` helpers; no new deps;
no event-handler changes; keep tool count minimal (3 logical groups above —
persona get/set, prefs get/append(+merge), profile distill collect/pending/clear).
