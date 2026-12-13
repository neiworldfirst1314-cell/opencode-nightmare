import { assertNotKilled, checkHard, checkSoft, clearKilled, isKilled } from "../budget.js"
import { loadSessionState } from "../session-state.js"
import { getUsageBaseline, getSubtreeBaseline, setUsageBaseline } from "../usage.js"
import { recordExcerpt } from "../preferences.js"
import { extractUsageFromEvent, incCompact, recordUsage } from "../usage.js"
import { strArg } from "./contracts.js"
import type { EffectiveConfig } from "./contracts.js"
import { maybeCompact } from "./host.js"
import { checkContext, deniedMessage, disabledMessage, extractCommandText, isDisabled, matchDenyReason } from "./policy.js"
import type { UsageSync } from "./runtime.js"
import { isSessionDisabled } from "./settings.js"

export function createGate(host: unknown, effectiveCfg: EffectiveConfig, usage: UsageSync) {
  const { syncHostUsage, syncSubtreeUsage, hostUsageCapable } = usage
  // ---- context threshold guidance (model-visible channel) ----------------
  // `tool.execute.before` is the only place the host reports a context ratio;
  // remember the last reading per session so the "context" hook can tell the
  // MODEL what to do. Nothing is inferred when no ratio was ever reported.
  const contextRatioBySession = new Map<string, number>()
  const contextWarnedBySession = new Set<string>()
  const compactFailedBySession = new Set<string>()

  /**
   * Text for the model (invisible to the user's message) when the context
   * ratio crosses a threshold.
   * - warn: injected once per crossing, then stays quiet.
   * - force + action:"compact": the host was compacted directly → no text.
   * - force + action:"ask": the model chooses (compact now, or finish the
   *   current step with a much narrower scope); re-sent until it acts.
   * - force + host compact FAILED: tells the model to ask the user to /compact.
   */
  const contextGuidance = (sessionID: string): string | null => {
    const sid = sessionID || "default"
    const eff = effectiveCfg(sid)
    if (compactFailedBySession.has(sid)) {
      return (
        "Nightmare: context is past the force threshold and the automatic compact call FAILED. " +
        "Stop new exploration; ask the user to run /compact before continuing."
      )
    }
    const ratio = contextRatioBySession.get(sid)
    if (typeof ratio !== "number" || !Number.isFinite(ratio)) return null
    const level = checkContext(eff, ratio)
    if (level === "ok") {
      contextWarnedBySession.delete(sid)
      compactFailedBySession.delete(sid)
      return null
    }
    const pct = Math.round(ratio * 100)
    if (level === "warn") {
      if (contextWarnedBySession.has(sid)) return null
      contextWarnedBySession.add(sid)
      return (
        `Nightmare: context is at ${pct}% (warn threshold ${Math.round(eff.context.warnAt * 100)}%). ` +
        "Narrow the scope now — prefer targeted reads/searches, and do not re-read what you already have."
      )
    }
    if (eff.context.action === "compact") return null
    return (
      `Nightmare: context is at ${pct}%, past the force threshold ` +
      `${Math.round(eff.context.forceAt * 100)}%. Choose now: run /compact to compact this conversation, ` +
      "or finish the current step with a much narrower scope and stop. Do not start new exploration."
    )
  }
  const fallbackWarned = new Set<string>()

  const onEvent = async ({ event }: { event: { type: string; properties?: Record<string, unknown> } }) => {
      const p = event.properties ?? {}
      const toolName = strArg(p.tool ?? p.name)
      if (event.type === "tool.execute.before") {
        const sessionID = strArg(p.sessionID, "default")
        // 0) Destructive-command denylist FIRST — enforced in both
        // sandbox and full modes; full CANNOT bypass. Payload-based only.
        const denyReason = matchDenyReason(extractCommandText(p as Record<string, unknown>, toolName))
        if (denyReason) {
          throw new Error(deniedMessage(denyReason))
        }
        // Per-session switch: everything except the denylist above is off.
        if (isSessionDisabled(sessionID)) return
        // Only the user-facing RPC can reset a budget. A model may inspect
        // the lock, but may not turn off its own gate to evade the limit.
        if (toolName === "nightmare_session_control" && p.op === "status") return
        if (isKilled(sessionID)) {
          const saved = loadSessionState().sessions[sessionID]
          if (saved?.disabled) return
          const next = saved?.usageBaseline
          const own = getUsageBaseline(sessionID)
          const child = getSubtreeBaseline(sessionID)
          if (next && (next.tokens !== own?.tokens || next.usd !== own.usd ||
              (next.subtreeTokens ?? 0) !== child.tokens || (next.subtreeUsd ?? 0) !== child.usd)) {
            setUsageBaseline(sessionID, next.tokens, next.usd, next.subtreeTokens, next.subtreeUsd)
            clearKilled(sessionID)
          }
          assertNotKilled(sessionID)
        }
        await Promise.allSettled([syncHostUsage(sessionID), syncSubtreeUsage(sessionID)])
        if (isSessionDisabled(sessionID)) return
        const eff = effectiveCfg(sessionID)
        const hard = checkHard(eff.budget.hard, sessionID)
        if (hard.exceeded) {
          throw new Error(hard.text)
        }
        const soft = checkSoft(eff.budget.soft, sessionID)
        if (soft.exceeded) {
          console.warn(soft.text) // reference only — never throws
        }
        if (toolName && isDisabled(eff, toolName)) throw new Error(disabledMessage(toolName))
        // 1) Sandbox advisory (sandbox only; full = silent pass on ordinary
        // tools). Reference only — never throws; host sandbox stays authoritative.
        if (toolName && eff.permissions.mode !== "full" && !toolName.startsWith("nightmare_")) {
          console.warn(`nightmare: sandbox mode — external tool "${toolName}" passes with advisory review only (denylist still enforced; host sandbox remains authoritative).`)
        }
        // Context self-judgment near thresholds (ratio supplied by host when available)
        const ratio = Number(p.contextRatio ?? p.contextUsage ?? NaN)
        if (Number.isFinite(ratio)) {
          // Remember the reading: the "context" hook turns it into guidance the
          // model can actually act on (ratio is the only signal we get, and it
          // arrives here, not in the hook).
          contextRatioBySession.set(sessionID, ratio)
          const v = checkContext(eff, ratio)
          if (v === "force") {
            try {
              const note = await maybeCompact(host, eff, sessionID)
              if (note.compacted) {
                incCompact(sessionID) // success-only counting
                compactFailedBySession.delete(sessionID)
                console.warn(note.text)
              } else {
                // action:"ask" (or no host API): the model decides. The
                // guidance text reaches it through the "context" hook.
                console.warn(note.text)
              }
            } catch (e) {
              // Host compact threw: tell the model to ask the user for /compact.
              compactFailedBySession.add(sessionID)
              console.warn((e as Error).message) /* no incCompact on failure */
            }
          } else if (v === "warn") {
            console.warn(`nightmare: context ${(ratio * 100).toFixed(0)}% ≥ warnAt — consider narrowing scope.`)
          } else {
            compactFailedBySession.delete(sessionID)
          }
        }
      }
      if (event.type === "tool.execute.after") {
        const sessionID = strArg(p.sessionID, "default")
        // Per-session switch: no measurement, no sticky-kill warning, no profile
        // auto-collect while the plugin is off for this session.
        if (isSessionDisabled(sessionID)) return
        // v2.0.26 `execute.after` has NO token fields. Tool output text is
        // not usage, and even numeric-looking output is not a token count.
        // While the host exposes session.get, the cumulative host snapshot is
        // the ONLY usage source — nothing is recorded from tool events.
        // Hosts without session.get keep the documented legacy fallback.
        if (!hostUsageCapable) {
          const found = extractUsageFromEvent(p as Record<string, unknown>)
          recordUsage(sessionID, found.tokens, found.usd)
          if (found.estimated && !fallbackWarned.has(sessionID)) {
            fallbackWarned.add(sessionID)
            console.warn(
              `nightmare: host session.get unavailable — budget uses tool-output ~estimates for session "${sessionID}" (approx., not exact).`,
            )
          }
        }
        // Arm the sticky kill marker so the next before-gate refuses directly.
        const hard = checkHard(effectiveCfg(sessionID).budget.hard, sessionID)
        if (hard.exceeded) {
          console.warn(hard.text)
        }
        // Profile auto-collect: buffer tool result text as a distill excerpt.
        // Best-effort only — failures/over-limit never throw. Profile tools'
        // own outputs are skipped (feedback loop guard).
        if (effectiveCfg(sessionID).profileAutoCollect && !toolName.startsWith("nightmare_persona") &&
            !toolName.startsWith("nightmare_prefs") && !toolName.startsWith("nightmare_profile")) {
          try {
            if ((p as Record<string, unknown>).error == null &&
                (p as Record<string, unknown>).success !== false) {
              const out = (p as Record<string, unknown>).output ??
                (p as Record<string, unknown>).result ??
                (p as Record<string, unknown>).text ??
                (p as Record<string, unknown>).content
              if (typeof out === "string" && out.trim()) recordExcerpt(sessionID, out)
            }
          } catch { /* auto-collect must never break the after-gate */ }
        }
      }
  }
  return { onEvent, contextGuidance }
}
