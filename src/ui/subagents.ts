import { sessionTokens } from "../subtree-usage.js"
import { clip, shortSid, compactNumber } from "./format.js"
import type { Runtime } from "./runtime.js"
import { toast } from "./feedback.js"

// Independent of the native active-only picker, tool metadata and Nightmare RPC.
export async function openSubagents(runtime: Runtime, sid = runtime.currentSessionID()): Promise<void> {
  if (!sid) return toast(runtime, "Open a session first.", "info")
  const { client, ui, data } = runtime.context
  const cursors: string[] = []
  try {
    for (;;) {
      const cursor = cursors.at(-1)
      const [page, active] = await Promise.all([
        client.session.list({ parentID: sid, limit: 50, ...(cursor ? { cursor } : {}) }),
        client.session.active?.().catch(() => undefined),
      ])
      if (runtime.currentSessionID() !== sid) return
      const children = page.data.filter((s) => s.parentID === sid && s.id && s.id !== sid)
      const parent: string | undefined = data.session.get(sid)?.parentID
      const next = page.cursor?.next
      const options = children.map((s) => {
        const state = active?.[s.id]?.type === "running" ? "running"
          : active ? s.outcome ?? "idle" : s.outcome ? `last: ${s.outcome}` : "unknown"
        const updated = new Date(s.time.updated).toLocaleString()
        const tokens = s.tokens ? `${compactNumber(sessionTokens(s.tokens))} tok` : ""
        return {
          title: `${s.agent || "Subagent"} · ${state} · ${shortSid(s.id)}`,
          description: clip((s.title || "").replace(/\s+/g, " "), 64),
          footer: [tokens, updated].filter(Boolean).join(" · "),
          value: s.id,
        }
      })
      if (parent && parent !== sid) options.push({ title: "Back to parent", description: shortSid(parent), footer: "", value: parent })
      if (cursor) options.push({ title: "Previous page", description: "", footer: "", value: "prev" })
      if (next && !cursors.includes(next)) options.push({ title: "Next page", description: "", footer: "", value: "next" })
      if (!options.length) return toast(runtime, "No direct subagents in this session.", "info")
      const choice = await ui.dialog.select({ title: "Nightmare · Subagents", options })
      if (!choice || runtime.currentSessionID() !== sid) return
      if (choice === "next" && next) { cursors.push(next); continue }
      if (choice === "prev") { cursors.pop(); continue }
      if (choice === parent || children.some((s) => s.id === choice)) {
        ui.router.navigate({ type: "session", sessionID: choice })
      }
      return
    }
  } catch {
    toast(runtime, "Could not open subagents. Check the OpenCode connection and retry.", "error")
  }
}
