import { injectAgentsSection } from "../agents-injection.js"
import type { AgentSummary } from "../agents-injection.js"
import { isRecord } from "./contracts.js"

/** Minimal surface `attachSessionHooks` needs from a built instance (testable). */
export interface SessionHookTarget {
  isSessionDisabled(sessionID: string): boolean
  takeAutoRunPrompt(sessionID: string): string | null
  rearmAutoRunPrompt(sessionID: string): void
  /** Model-visible context-threshold guidance (null = nothing to say). */
  contextGuidance(sessionID: string): string | null
  orchestratorAgent(): string
  orchestratorPersona(sessionID: string): string
  subagentConcurrency(sessionID: string): number
  /** Live delegation targets from the host agent registry (cached). */
  hostAgents(): Promise<AgentSummary[]>
  /** False when the user turned the agents-section replacement off. */
  agentsInjectionEnabled(): boolean
}

/**
 * Wire the host session hooks:
 *  - "prompt": only a fallback (visible suffix) when no "context" hook exists;
 *  - "context": re-armed run intake (while the run is still `forked`) +
 *    orchestrator persona, both invisible to the user's visible message text.
 * Never throws: a missing/broken host hook must not break prompts.
 */
export async function attachSessionHooks(ctx: unknown, built: SessionHookTarget): Promise<void> {
  let contextHookInstalled = false
  try {
    const sessionHook = (ctx as {
      session?: { hook?: (name: string, cb: (ev: unknown) => void) => Promise<unknown> }
    }).session?.hook
    if (typeof sessionHook !== "function") {
      console.warn("nightmare: host session.hook unavailable — auto-run ledger still created, prompt injection off.")
      return
    }
    await sessionHook.call((ctx as { session: unknown }).session, "prompt", (ev: unknown) => {
      try {
        const rec = isRecord(ev) ? ev : null
        const prompt = rec && isRecord(rec.prompt) ? rec.prompt as Record<string, unknown> : null
        const sid = rec && typeof rec.sessionID === "string" ? rec.sessionID : ""
        if (!sid) return
        if (built.isSessionDisabled(sid)) return
        // A new user message re-arms the intake while the run is still
        // `forked`, so a greeting-first turn cannot burn the only prompt.
        built.rearmAutoRunPrompt(sid)
        if (!prompt || typeof prompt.text !== "string") return
        // Context hook is the invisible channel; only fall back to mutating the
        // visible prompt if that channel is unavailable.
        if (contextHookInstalled) return
        const injected = built.takeAutoRunPrompt(sid)
        if (!injected) return
        prompt.text = `${prompt.text}\n\n${injected}`
      } catch {
        /* injection must never break a prompt */
      }
    })
    await sessionHook.call((ctx as { session: unknown }).session, "context", async (ev: unknown) => {
      try {
        const rec = isRecord(ev) ? ev : null
        if (!rec) return
        const sid = typeof rec.sessionID === "string" ? rec.sessionID : ""
        if (!sid || built.isSessionDisabled(sid)) return
        const system = Array.isArray(rec.system) ? rec.system as unknown[] : null
        if (!system) return
        // Invisible one-shot intake (consumed here, so the user's prompt text
        // stays exactly what they typed).
        const intake = built.takeAutoRunPrompt(sid)
        if (intake) system.push({ type: "text", text: intake })
        // Context-threshold guidance reaches the MODEL, not the console. For
        // action:"ask" this is what makes "let the model choose" real; for a
        // failed forced compact it tells the model to ask for /compact.
        const guidance = built.contextGuidance(sid)
        if (guidance) system.push({ type: "text", text: guidance })
        const agent = typeof rec.agent === "string" ? rec.agent.trim().toLowerCase() : ""
        // Delegation targets are injected ONLY for the orchestrator (the agent
        // that actually delegates). Injecting "you can call subagent" into a
        // subagent's own prompt is wrong: fixer/explorer cannot delegate, and
        // telling them otherwise invites refused calls (or nesting).
        if (agent && agent === built.orchestratorAgent() && built.agentsInjectionEnabled()) {
          try {
            const agents = await built.hostAgents()
            if (agents.length > 0) {
              const result = injectAgentsSection(system, agents, { self: agent })
              // Opt-in diagnostic: never prints prompt text, only what happened
              // and which names were offered. Default off (no log noise).
              if (process.env.NIGHTMARE_DEBUG_AGENTS === "1") {
                const names = agents.map((a) => `${a.name}:${a.mode ?? "?"}${a.hidden ? ":hidden" : ""}`).join(",")
                console.warn(
                  `nightmare: agents injection ${result.replaced > 0 ? "replaced" : "appended"} self=${agent} registry=${names}`,
                )
              }
            }
          } catch {
            /* registry unavailable → leave the prompt untouched */
          }
        }
        if (!agent || agent !== built.orchestratorAgent()) return
        const concurrency = built.subagentConcurrency(sid)
        system.push({
          type: "text",
          text:
            `Subagent concurrency limit: at most ${concurrency} subagents may RUN at the same time. ` +
            `This is a concurrency cap, not a total budget: the total number of subagents over the task is unlimited. ` +
            `Queue the rest and start each new one when a running slot frees up. ` +
            `If the host or OMO enforces a lower background/subagent concurrency, obey the lower value (do not double-count).`,
        })
        const text = built.orchestratorPersona(sid).trim()
        if (!text) return
        system.push({ type: "text", text })
      } catch {
        /* persona/intake injection must never break a request */
      }
    })
    contextHookInstalled = true
  } catch {
    console.warn("nightmare: session.hook(\"prompt\"|\"context\") registration failed — prompt injection off.")
  }
}
