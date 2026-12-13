import { clampFixRounds, resolveAssesserConfig } from "../agents/assesser.js"
import { resolveMirrorConfig } from "../agents/mirror.js"
import type { MirrorTarget } from "../agents/mirror.js"
import { loadSessionState, patchSessionState } from "../session-state.js"
import { setUsageBaseline } from "../usage.js"
import type { NightmareConfig, PermissionMode } from "./config.js"

// ---- per-session plugin switch (in-memory, ≤50 sessions) ------------------
// Disabled = the plugin stops acting on that session: budget/context/disabledTools
// gates are skipped (the destructive-command DENYLIST is still enforced), Mirror
// and profile auto-collect are off, auto-run is off, and every nightmare_* tool
// except nightmare_session_control is refused.
const sessionDisabled = new Set<string>()
/** True while buildNightmare restores persisted state; suppress write-back. */
let sessionStateRestoring = false

export function isSessionDisabled(sessionID: string): boolean {
  return sessionDisabled.has(sessionID || "default")
}

export function setSessionDisabled(sessionID: string, disabled: boolean): boolean {
  const sid = sessionID || "default"
  if (!disabled) {
    const changed = sessionDisabled.delete(sid)
    if (changed && !sessionStateRestoring) patchSessionState(sid, { disabled: false })
    return false
  }
  const changed = !sessionDisabled.has(sid)
  sessionDisabled.delete(sid)
  sessionDisabled.add(sid)
  while (sessionDisabled.size > 50) {
    const oldest = sessionDisabled.values().next().value as string | undefined
    if (oldest === undefined) break
    sessionDisabled.delete(oldest)
  }
  if (changed && !sessionStateRestoring) patchSessionState(sid, { disabled: true })
  return true
}

export function createSettings(cfg: NightmareConfig) {
  // Assesser config: explicit NightmareConfig value wins; otherwise env/default
  // via resolveAssesserConfig (NIGHTMARE_REFINE_AFTER_ACCEPT / NIGHTMARE_MAX_FIX_ROUNDS).
  const assesserCfg = resolveAssesserConfig({
    ...(cfg.refineAfterAccept === undefined ? {} : { refineAfterAccept: cfg.refineAfterAccept }),
    ...(cfg.maxFixRounds === undefined ? {} : { maxFixRounds: cfg.maxFixRounds }),
  })
  // Mirror config: explicit NightmareConfig value wins; otherwise env/default
  // via resolveMirrorConfig (NIGHTMARE_MIRROR_TARGET).
  const mirrorTarget = cfg.mirror?.target
  const mirrorCfg = resolveMirrorConfig(
    mirrorTarget === "persona" || mirrorTarget === "prefs" || mirrorTarget === "both"
      ? { defaultTarget: mirrorTarget }
      : undefined,
  )
  // ---- settings scopes ---------------------------------------------------
  // Global config (cfg) is the persisted default every new session inherits.
  // In-session edits are an in-memory overlay for that session only: they
  // never touch cfg or the config file, so they cannot leak into new sessions.
  type SessionSettings = {
    permissionsMode?: PermissionMode
    budget?: NightmareConfig["budget"]
    context?: NightmareConfig["context"]
    disabledTools?: string[]
    mirrorTarget?: MirrorTarget
    mirrorModel?: string | null
    orchestratorPersona?: string
    subagentConcurrency?: number
    refineAfterAccept?: boolean
    maxFixRounds?: number
  }
  const sessionSettings = new Map<string, SessionSettings>()
  const MAX_SESSION_SETTINGS = 100
  const rememberSessionSettings = (sid: string, next: SessionSettings): void => {
    // Refresh LRU position; cap so a long-lived server cannot grow unbounded.
    sessionSettings.delete(sid)
    sessionSettings.set(sid, next)
    while (sessionSettings.size > MAX_SESSION_SETTINGS) {
      const oldest = sessionSettings.values().next().value
      if (oldest === undefined) break
      for (const [key, value] of sessionSettings) {
        if (value === oldest) { sessionSettings.delete(key); break }
      }
    }
    // Per-session settings survive a reconnect; new sessions still have no
    // entry here and therefore keep inheriting the global defaults.
    if (!sessionStateRestoring) {
      patchSessionState(sid, { settings: next as Record<string, unknown> })
    }
  }
  // Restore persisted session state BEFORE any gate/status read. Disabled is
  // restored through the normal setter (write-back suppressed) so the same
  // 50-session cap applies; settings/baselines are plain maps.
  {
    const persisted = loadSessionState()
    sessionStateRestoring = true
    try {
      for (const [sid, rec] of Object.entries(persisted.sessions)) {
        if (!sid || !rec || typeof rec !== "object") continue
        if (rec.settings && typeof rec.settings === "object" && !Array.isArray(rec.settings)) {
          rememberSessionSettings(sid, rec.settings as SessionSettings)
        }
        if (rec.disabled === true) setSessionDisabled(sid, true)
        if (rec.usageBaseline) {
          setUsageBaseline(
            sid,
            rec.usageBaseline.tokens,
            rec.usageBaseline.usd,
            rec.usageBaseline.subtreeTokens ?? 0,
            rec.usageBaseline.subtreeUsd ?? 0,
          )
        }
      }
    } finally {
      sessionStateRestoring = false
    }
  }
  /** Effective config for one session: global cfg overlaid with session edits. */
  const effectiveCfg = (sessionID: string): NightmareConfig => {
    const o = sessionSettings.get(sessionID || "default")
    if (!o) return cfg
    const mirror = { ...(cfg.mirror ?? {}) }
    if (o.mirrorTarget !== undefined) mirror.target = o.mirrorTarget
    if (o.mirrorModel !== undefined) mirror.model = o.mirrorModel
    return {
      ...cfg,
      permissions: o.permissionsMode ? { mode: o.permissionsMode } : cfg.permissions,
      refineAfterAccept: o.refineAfterAccept ?? cfg.refineAfterAccept,
      budget: o.budget ?? cfg.budget,
      context: o.context ?? cfg.context,
      disabledTools: o.disabledTools ?? cfg.disabledTools,
      mirror,
      orchestratorPersona: o.orchestratorPersona ?? cfg.orchestratorPersona,
      subagentConcurrency: o.subagentConcurrency ?? cfg.subagentConcurrency,
      maxFixRounds: o.maxFixRounds ?? cfg.maxFixRounds,
    }
  }
  /** Session override → cfg.mirror.target → env/default (mirrorCfg). */
  const effectiveMirrorTarget = (sessionID: string): MirrorTarget => {
    const o = sessionSettings.get(sessionID || "default")
    if (o?.mirrorTarget) return o.mirrorTarget
    const t = cfg.mirror?.target
    if (t === "persona" || t === "prefs" || t === "both") return t
    return mirrorCfg.defaultTarget
  }
  const liveSettingsSnapshot = (sessionID = "default", scope: "session" | "global" = "session") => {
    const e = scope === "global" ? cfg : effectiveCfg(sessionID)
    return {
      permissionsMode: e.permissions.mode,
      refineAfterAccept: e.refineAfterAccept ?? assesserCfg.refineAfterAccept,
      mirrorTarget: scope === "global" ? (cfg.mirror?.target ?? mirrorCfg.defaultTarget) : effectiveMirrorTarget(sessionID),
      mirrorModel: typeof e.mirror?.model === "string" && e.mirror.model.trim() ? e.mirror.model.trim() : null,
      orchestratorPersona: e.orchestratorPersona ?? "",
      subagentConcurrency: e.subagentConcurrency,
      maxFixRounds: clampFixRounds(e.maxFixRounds ?? assesserCfg.maxFixRounds),
      disabledTools: [...e.disabledTools],
      budget: e.budget,
      context: e.context,
    }
  }
  return { cfg, assesserCfg, mirrorCfg, effectiveCfg, effectiveMirrorTarget, liveSettingsSnapshot, sessionSettings, rememberSessionSettings }
}
export type Settings = ReturnType<typeof createSettings>
