import { clampDualBudget, clearKilled } from "../budget.js"
import type { ForkView } from "../fork-view.js"
import { readQuotaState, redactQuotaText, resolveQuotaStateDir } from "../quota.js"
import { patchSessionState } from "../session-state.js"
import { buildStatusSnapshot, clockClear, clockSet, validateSettingsPatch } from "../settings-rpc.js"
import { getAuthoritativeUsage, resetUsage } from "../usage.js"
import { configFilePath, persistConfigPatch } from "./config.js"
import type { Consent } from "./consent.js"
import { isRecord } from "./contracts.js"
import type { QuotaService } from "./quota-service.js"
import type { UsageSync } from "./runtime.js"
import { isSessionDisabled, setSessionDisabled } from "./settings.js"
import type { Settings } from "./settings.js"

export function createHandlers(
  host: unknown, settings: Settings, consent: Consent, usage: UsageSync,
  quota: QuotaService, forkViewFor: (sid: string) => Promise<ForkView>,
  triggerMirror: (sid: string) => Promise<unknown>, refreshDynamicTools: () => Promise<{refreshed: string[], missing: string[]}>,
) {
  const { cfg, effectiveCfg, liveSettingsSnapshot, sessionSettings, rememberSessionSettings, mirrorCfg, assesserCfg } = settings
  const { syncHostUsage, syncSubtreeUsage, collectModels } = usage
  const { liveQuota, quotaTool, refreshQuotaTargets } = quota
  const { resetAutoRunSession } = consent
  type ModelsScan = Awaited<ReturnType<typeof collectModels>>
  const statusSnapshotFor = (sid: string, models?: ModelsScan | null): unknown => {
    const eff = effectiveCfg(sid)
    return buildStatusSnapshot({
      sessionID: sid,
      soft: eff.budget.soft,
      hard: eff.budget.hard,
      warnAt: eff.context.warnAt,
      forceAt: eff.context.forceAt,
      action: eff.context.action,
      disabled: isSessionDisabled(sid),
      models: models?.rows,
      modelsSource: models && models.ok ? "host" : "none",
      modelsAt: models?.at ?? null,
    })
  }

  return {
    "settings.get": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const scope = rec.scope === "global" ? "global" : "session"
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      return {
        ok: true,
        scope,
        ...(scope === "session" ? { sessionID: sid } : {}),
        snapshot: liveSettingsSnapshot(sid, scope),
      }
    },
    "settings.set": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const scope = rec.scope === "global" ? "global" : "session"
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      const base = scope === "global" ? cfg : effectiveCfg(sid)
      const v = validateSettingsPatch(input, base.context)
      const applied: string[] = []
      if (scope === "session") {
        // Session-only overlay: apply to this conversation, never to cfg and
        // never to the config file, so new sessions keep the global defaults.
        const prev = sessionSettings.get(sid) ?? {}
        const next: NonNullable<ReturnType<typeof sessionSettings.get>> = { ...prev }
        if (v.permissionsMode) {
          next.permissionsMode = v.permissionsMode
          applied.push("permissionsMode")
        }
        if (v.refineAfterAccept !== undefined) {
          next.refineAfterAccept = v.refineAfterAccept
          applied.push("refineAfterAccept")
        }
        if (v.mirrorTarget) {
          next.mirrorTarget = v.mirrorTarget
          applied.push("mirrorTarget")
        }
        if (v.mirrorModel !== undefined) {
          next.mirrorModel = v.mirrorModel
          applied.push("mirrorModel")
        }
        if (v.orchestratorPersona !== undefined) {
          next.orchestratorPersona = v.orchestratorPersona
          applied.push("orchestratorPersona")
        }
        if (v.subagentConcurrency !== undefined) {
          next.subagentConcurrency = v.subagentConcurrency
          applied.push("subagentConcurrency")
        }
        if (v.maxFixRounds !== undefined) {
          next.maxFixRounds = v.maxFixRounds
          applied.push("maxFixRounds")
        }
        if (v.disabledTools !== undefined) {
          next.disabledTools = v.disabledTools
          applied.push("disabledTools")
        }
        if (v.budgetSoft || v.budgetHard) {
          next.budget = clampDualBudget(v.budgetSoft ?? base.budget.soft, v.budgetHard ?? base.budget.hard)
          applied.push("budget")
        }
        if (v.context) {
          next.context = v.context
          applied.push("context")
        }
        if (applied.length > 0) rememberSessionSettings(sid, next)
        return {
          ok: true,
          scope: "session",
          sessionID: sid,
          applied,
          rejected: v.rejected,
          persisted: false,
          configPath: configFilePath(),
          toolsRefreshed: [],
          toolsMissing: [],
          snapshot: liveSettingsSnapshot(sid, "session"),
        }
      }
      // Global scope: the persisted default every new session inherits.
      if (v.permissionsMode) {
        cfg.permissions = { mode: v.permissionsMode }
        applied.push("permissionsMode")
      }
      if (v.refineAfterAccept !== undefined) {
        cfg.refineAfterAccept = v.refineAfterAccept
        assesserCfg.refineAfterAccept = v.refineAfterAccept
        applied.push("refineAfterAccept")
      }
      if (v.mirrorTarget) {
        cfg.mirror = { ...(cfg.mirror ?? {}), target: v.mirrorTarget }
        mirrorCfg.defaultTarget = v.mirrorTarget
        applied.push("mirrorTarget")
      }
      if (v.mirrorModel !== undefined) {
        cfg.mirror = { ...(cfg.mirror ?? {}), model: v.mirrorModel }
        applied.push("mirrorModel")
      }
      if (v.orchestratorPersona !== undefined) {
        cfg.orchestratorPersona = v.orchestratorPersona
        applied.push("orchestratorPersona")
      }
      if (v.subagentConcurrency !== undefined) {
        cfg.subagentConcurrency = v.subagentConcurrency
        applied.push("subagentConcurrency")
      }
      if (v.maxFixRounds !== undefined) {
        cfg.maxFixRounds = v.maxFixRounds
        assesserCfg.maxFixRounds = v.maxFixRounds
        applied.push("maxFixRounds")
      }
      if (v.disabledTools !== undefined) {
        cfg.disabledTools = v.disabledTools
        applied.push("disabledTools")
      }
      if (v.budgetSoft || v.budgetHard) {
        cfg.budget = clampDualBudget(v.budgetSoft ?? cfg.budget.soft, v.budgetHard ?? cfg.budget.hard)
        applied.push("budget")
      }
      if (v.context) {
        cfg.context = v.context
        applied.push("context")
      }
      // Persist the changed subset so a reconnect cannot restore factory
      // defaults. Best-effort: in-memory mutation already succeeded; a failed
      // write is reported honestly (persisted:false) instead of pretending.
      const persistPatch: Record<string, unknown> = {}
      if (v.permissionsMode) persistPatch.permissions = { mode: v.permissionsMode }
      if (v.refineAfterAccept !== undefined) persistPatch.refineAfterAccept = v.refineAfterAccept
      if (v.mirrorTarget !== undefined || v.mirrorModel !== undefined) {
        const mirror: Record<string, unknown> = {}
        if (v.mirrorTarget !== undefined) mirror.target = v.mirrorTarget
        if (v.mirrorModel !== undefined) mirror.model = v.mirrorModel
        persistPatch.mirror = mirror
      }
      if (v.orchestratorPersona !== undefined) persistPatch.orchestratorPersona = v.orchestratorPersona
      if (v.budgetSoft || v.budgetHard) {
        persistPatch.budget = { soft: cfg.budget.soft, hard: cfg.budget.hard }
      }
      if (v.context) persistPatch.context = cfg.context
      if (v.subagentConcurrency !== undefined) persistPatch.subagentConcurrency = cfg.subagentConcurrency
      if (v.maxFixRounds !== undefined) persistPatch.maxFixRounds = cfg.maxFixRounds
      if (v.disabledTools !== undefined) persistPatch.disabledTools = cfg.disabledTools
      let persisted = true
      let persistError: string | undefined
      if (Object.keys(persistPatch).length > 0) {
        try {
          await persistConfigPatch(persistPatch)
        } catch (e) {
          persisted = false
          persistError = e instanceof Error ? e.message : String(e)
        }
      }
      const tools = await refreshDynamicTools()
      return {
        ok: true,
        scope: "global",
        applied,
        rejected: v.rejected,
        persisted,
        configPath: configFilePath(),
        ...(persistError ? { persistError } : {}),
        toolsRefreshed: tools.refreshed,
        toolsMissing: tools.missing,
        snapshot: liveSettingsSnapshot(sid, "global"),
      }
    },
    "status.get": async (input: unknown): Promise<unknown> => {
      const sid = isRecord(input) && typeof input.sessionID === "string" && input.sessionID ? input.sessionID : "default"
      const [models] = await Promise.all([collectModels(sid), syncHostUsage(sid), syncSubtreeUsage(sid)])
      return {
        ok: true,
        status: statusSnapshotFor(sid, models),
      }
    },
    "fork.view": async (input: unknown): Promise<unknown> => {
      const sid = isRecord(input) && typeof input.sessionID === "string" && input.sessionID
        ? input.sessionID
        : ""
      if (!sid) return { ok: false, error: "fork.view needs { sessionID: string }" }
      try {
        return { ok: true, view: await forkViewFor(sid) }
      } catch (err) {
        return { ok: false, error: `fork.view failed: ${String((err as Error)?.message ?? err).slice(0, 160)}` }
      }
    },
    "session.set": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      if (typeof rec.disabled !== "boolean") {
        return { ok: false, error: "session.set needs { disabled: boolean }" }
      }
      const disabled = setSessionDisabled(sid, rec.disabled)
      // Restore the user's original behaviour for this session: the auto-run
      // ledger/injection and any pending fork-confirm form are dropped.
      if (disabled) resetAutoRunSession(sid)
      // Task says server-first: the reply carries the confirmed snapshot so the
      // TUI only flips the switch when the server actually applied it.
      try {
        await syncHostUsage(sid, false)
      } catch {
        /* unknown stays unknown */
      }
      const models = await collectModels(sid, false)
      return { ok: true, sessionID: sid, disabled, restored: disabled, snapshot: statusSnapshotFor(sid, models) }
    },
    "clock.set": async (input: unknown): Promise<unknown> => clockSet(input),
    "clock.clear": async (input: unknown): Promise<unknown> => clockClear(input),
    "budget.reset": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      // The baseline is captured from the CURRENT reading, so refresh the host
      // snapshot (and the delegated subtree) first. Resetting an unknown/stale
      // counter produced baseline 0, which made the next snapshot look like the
      // reset never happened ("TUI says reset, gate still counts").
      const [self, children] = await Promise.allSettled([syncHostUsage(sid, true), syncSubtreeUsage(sid, true)])
      if ((usage.hostUsageCapable && (self.status === "rejected" || !self.value)) || children.status === "rejected") {
        return { ok: false, error: "Could not refresh current usage. Budget unchanged." }
      }
      // Clear both halves of the lock: the consumption baseline (host totals
      // are cumulative, so a counter reset alone would be re-added on the next
      // snapshot) and the sticky hard-kill marker. Configured limits untouched.
      const reset = resetUsage(sid)
      clearKilled(sid)
      const persisted = patchSessionState(sid, {
        usageBaseline: {
          tokens: reset.baseline.tokens,
          usd: reset.baseline.usd,
          subtreeTokens: reset.subtreeBaseline.tokens,
          subtreeUsd: reset.subtreeBaseline.usd,
        },
      })
      const used = getAuthoritativeUsage(sid)
      return {
        ok: true,
        sessionID: sid,
        baseline: reset.baseline,
        before: reset.before,
        used,
        persisted,
        status: statusSnapshotFor(sid),
      }
    },
    "tools.list": async (): Promise<unknown> => {
      try {
        const domain = (host as {
          tool?: { list?: () => Promise<unknown> }
        }).tool
        const raw = await domain?.list?.()
        const rows = Array.isArray(raw) ? raw : []
        const names: string[] = []
        for (const row of rows) {
          if (!isRecord(row) || typeof row.id !== "string") continue
          if (row.id === "nightmare_session_control") continue
          names.push(row.id)
        }
        return {
          ok: true,
          tools: [...new Set(names)].sort((a, b) => a.localeCompare(b)),
        }
      } catch (e) {
        return {
          ok: false,
          tools: [],
          error: e instanceof Error ? e.message : String(e),
        }
      }
    },
    "quota.get": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      // `json:true` returns the structured summary so the TUI can build compact
      // sidebar rows without re-parsing the human report text. Read-only.
      if (rec.json === true) {
        try {
          const summary = readQuotaState(resolveQuotaStateDir())
          // Refresh targets cheaply (config may have changed) then read the
          // lazy snapshot. First read with no cache waits once so the sidebar
          // does not show an empty live section on a cold start.
          refreshQuotaTargets()
          let live = liveQuota.snapshot()
          if (live.providers.length === 0) live = await liveQuota.refresh()
          return { ok: true, state: summary, live }
        } catch (e) {
          return {
            ok: false,
            error: redactQuotaText(e instanceof Error ? e.message : String(e)),
          }
        }
      }
      return { ok: true, report: await quotaTool.execute(rec) }
    },
    "mirror.trigger": async (input: unknown): Promise<unknown> => {
      const sid = isRecord(input) && typeof input.sessionID === "string" && input.sessionID ? input.sessionID : "default"
      return triggerMirror(sid)
    },
  }
}
