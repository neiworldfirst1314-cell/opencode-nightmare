import { isMirrorRunning } from "../settings-rpc.js"
import { recordHostUsage } from "../usage.js"
import { isRecord } from "./contracts.js"
import type { Nightmare } from "./runtime.js"

/** Event dispatch never waits on model calls. Child totals refresh on every
 * terminal event, including interruption. Idle is only a host usage hint. */
export function dispatch(runtime: Nightmare, event: unknown) {
  if (!isRecord(event) || !isRecord(event.data)) return
  const { type, data } = event
  const sid = typeof data.sessionID === "string" ? data.sessionID : ""
  if (type === "form.cancelled" && typeof data.id === "string") {
    runtime.resolveForkFormCancel(data.id, sid)
    return
  }
  if (!sid) return
  switch (type) {
    case "session.usage.updated":
      if (isRecord(data.tokens)) recordHostUsage(sid, data.cost ?? 0, data.tokens)
      return
    case "form.replied":
      if (typeof data.id === "string") runtime.resolveForkFormReply(data.id, sid, data.answer)
      return
    case "session.created": {
      const parent = typeof data.parentID === "string" ? data.parentID : undefined
      runtime.markSubagentSession(sid, !!parent, parent)
      if (!parent) void runtime.requestAutoRunFork(sid).catch(() => {})
      return
    }
    case "session.idle":
    case "session.compaction.ended":
      if (!runtime.isSessionDisabled(sid)) void runtime.syncHostUsage(sid, true)
      return
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted": {
      const parent = runtime.parentOfSubagent(sid)
      if (parent && !runtime.isSessionDisabled(parent)) void runtime.syncSubtreeUsage(parent, true).catch(() => {})
      if (runtime.isSessionDisabled(sid) || runtime.isMirrorChildSession(sid)) return
      void runtime.syncHostUsage(sid, true)
      if (type !== "session.execution.succeeded" || runtime.isSubagentSession(sid)) return
      void runtime.syncSubtreeUsage(sid, true).catch(() => {})
      void runtime.collectModels(sid, true).catch(() => {})
      if (!isMirrorRunning(sid)) void runtime.triggerMirror(sid).catch(() => {})
    }
  }
}

export async function listen(host: unknown, runtime: Nightmare, signal: AbortSignal) {
  const events = (host as { event?: { subscribe?: (input: { signal: AbortSignal }) => AsyncIterable<unknown> } }).event
  if (typeof events?.subscribe !== "function") return
  try {
    for await (const event of await events.subscribe({ signal })) {
      if (signal.aborted) break
      try { dispatch(runtime, event) }
      catch { console.warn("nightmare: ignored invalid host event") }
    }
  } catch {
    if (!signal.aborted) console.warn("nightmare: event stream unavailable, using on-demand reads")
  }
}
