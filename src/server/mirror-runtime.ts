import { isMirrorRunning, runMirrorNow } from "../settings-rpc.js"
import { isRecord } from "./contracts.js"
import type { Settings } from "./settings.js"

export function createMirrorRuntime(host: unknown, settings: Settings, subagentSessions: Set<string>, markSubagentSession: (sid: string, child: boolean, parentID?: string) => void) {
  const { effectiveCfg, effectiveMirrorTarget } = settings
  // Server-side session host for Mirror (same-session generate, no child
  // sessions). Bound late against the live host object.
  const mirrorHostOf = (hostObj: unknown): { generate: (input: { sessionID: string; prompt: string }) => Promise<{ text: string }>; context: (input: { sessionID: string }) => Promise<unknown> } | null => {
    try {
      const session = (hostObj as { session?: unknown } | null)?.session
      if (!session || typeof session !== "object") return null
      const s = session as Record<string, unknown>
      if (typeof s.generate !== "function" || typeof s.context !== "function") return null
      return {
        generate: (input) => (s.generate as (i: unknown) => Promise<{ text: string }>)(input),
        context: (input) => (s.context as (i: unknown) => Promise<unknown>)(input),
      }
    } catch {
      return null
    }
  }
  // Mirror with a dedicated model. v2.0.26 `session.generate` has NO model
  // field, so the only accurate path is a CHILD session created with that
  // model (nested under the parent), generate, then remove it. Only used when
  // the user configures `mirror.model`; default stays same-session (no child
  // session ever created). Failure falls back to the session model once.
  const mirrorModelWarned = new Set<string>()
  // Child sessions created solely for a mirror-model run. Their own
  // execution.succeeded must NEVER trigger another Mirror (recursion guard).
  const mirrorChildSessions = new Set<string>()
  const trackMirrorChild = (sid: string): void => {
    mirrorChildSessions.add(sid)
    while (mirrorChildSessions.size > 50) {
      const oldest = mirrorChildSessions.values().next().value as string | undefined
      if (oldest === undefined) break
      mirrorChildSessions.delete(oldest)
    }
  }
  const generateMirrorWithModel = async (
    session: Record<string, unknown>,
    sid: string,
    prompt: string,
    modelRef: string,
  ): Promise<{ text: string }> => {
    const { create, remove } = session
    const generate = session.generate
    if (typeof create !== "function" || typeof remove !== "function" || typeof generate !== "function") {
      throw new Error("host lacks session.create/remove")
    }
    const slash = modelRef.indexOf("/")
    if (slash <= 0) throw new Error(`invalid mirror model ref "${modelRef}"`)
    const providerID = modelRef.slice(0, slash)
    const id = modelRef.slice(slash + 1)
    const created = await (create as (i: unknown) => Promise<unknown>).call(session, {
      parentID: sid,
      model: { providerID, id },
      title: "nightmare-mirror",
    })
    const rec = isRecord(created) ? created : null
    const childID = rec && typeof rec.sessionID === "string"
      ? rec.sessionID
      : rec && typeof rec.id === "string" ? rec.id : ""
    if (!childID) throw new Error("session.create returned no session id")
    trackMirrorChild(childID)
    try {
      const out = await (generate as (i: unknown) => Promise<unknown>).call(session, { sessionID: childID, prompt })
      const text = isRecord(out) && typeof out.text === "string" ? out.text : ""
      return { text }
    } finally {
      try {
        await (remove as (i: unknown) => Promise<unknown>).call(session, { sessionID: childID })
      } catch {
        /* best-effort cleanup; a leftover child session is reported by the host, not hidden */
      }
      mirrorChildSessions.delete(childID)
    }
  }

  // Single entry for automatic + RPC-triggered Mirror: singleflight inside
  // runMirrorNow dedupes; reads live cfg so settings.set takes effect.
  const triggerMirror = async (sid: string): Promise<{ ok: boolean; state: string; note: string }> => {
    const id = sid || "default"
    if (subagentSessions.has(id)) {
      return { ok: false, state: "skipped", note: "child session (subagent) — mirror skipped" }
    }
    // Defensive: if session.created was missed (plugin reload mid-session), ask
    // the host once whether this is a child session.
    try {
      const info = await (host as { session?: { get?: (i: { sessionID: string }) => Promise<unknown> } })?.session?.get?.({ sessionID: id })
      if (isRecord(info) && typeof info.parentID === "string" && info.parentID) {
        markSubagentSession(id, true)
        return { ok: false, state: "skipped", note: "child session (subagent) — mirror skipped" }
      }
    } catch {
      /* no host lookup → fall through */
    }
    if (isMirrorRunning(id)) return { ok: false, state: "running", note: "mirror already running for this session" }
    const mh = mirrorHostOf(host)
    if (!mh) return { ok: false, state: "failed", note: "host session.generate/context unavailable on this host" }
    const eff = effectiveCfg(id)
    const modelRef = typeof eff.mirror?.model === "string" ? eff.mirror.model.trim() : ""
    const hostSession = (host as { session?: Record<string, unknown> } | null)?.session
    const routed = modelRef && hostSession
      ? {
          ...mh,
          generate: async (input: { sessionID: string; prompt: string }) => {
            try {
              return await generateMirrorWithModel(hostSession, input.sessionID, input.prompt, modelRef)
            } catch (err) {
              if (!mirrorModelWarned.has(id)) {
                mirrorModelWarned.add(id)
                const msg = err instanceof Error ? err.message : String(err)
                console.warn(`nightmare: mirror model "${modelRef}" unavailable (${msg}) — falling back to the session model.`)
              }
              return mh.generate(input)
            }
          },
        }
      : mh
    const res = await runMirrorNow(routed, { hard: eff.budget.hard, mirrorTarget: effectiveMirrorTarget(id) }, id)
    return { ok: res.ok, state: res.state, note: res.note }
  }
  return { mirrorHostOf, mirrorChildSessions, triggerMirror }
}
