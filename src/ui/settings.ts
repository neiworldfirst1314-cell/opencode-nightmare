import type { SettingsSnapshot } from "../settings-rpc.js"
import type {
  PermissionMode,
  BudgetUnit,
  ContextAction,
  MirrorTarget,
  SettingsScope,
  SettingKey,
} from "./types.js"
import { parseLimit, parseSettingsSetReply } from "./decode.js"
import { isRecord, clip, errorText, fmtPair, fmtLimit, fmtHardLimit, hardLimitOff, pct } from "./format.js"
import type { Runtime } from "./runtime.js"
import { toast } from "./feedback.js"
import { refreshCurrent } from "./actions.js"
import { aboutMessage } from "./reports.js"

/** Whether the server's final snapshot still carries the value we requested for `key`. */
function patchMatches(snapshot: SettingsSnapshot, key: string, value: unknown): boolean {
  switch (key) {
    case "permissionsMode":
      return value === snapshot.permissionsMode
    case "refineAfterAccept":
      return value === snapshot.refineAfterAccept
    case "mirrorTarget":
      return value === snapshot.mirrorTarget
    case "mirrorModel": {
      // Server normalizes "" (and trimmed empties) to null = inherit.
      const requested = typeof value === "string" ? value.trim() || null : null
      return requested === snapshot.mirrorModel
    }
    case "orchestratorPersona":
      // Server trims; empty string clears.
      return typeof value === "string" && value.trim() === snapshot.orchestratorPersona
    case "subagentConcurrency":
      return value === snapshot.subagentConcurrency
    case "maxFixRounds":
      return value === snapshot.maxFixRounds
    case "disabledTools": {
      if (!Array.isArray(value) || value.some((t) => typeof t !== "string")) return false
      const norm = (list: string[]) => [...list].map((t) => t.trim()).filter(Boolean).sort()
      return norm(value as string[]).join(",") === norm(snapshot.disabledTools).join(",")
    }
    case "budgetSoft": {
      const t = parseLimit(value)
      return !!t && t.limit === snapshot.budget.soft.limit && t.unit === snapshot.budget.soft.unit
    }
    case "budgetHard": {
      const t = parseLimit(value)
      return !!t && t.limit === snapshot.budget.hard.limit && t.unit === snapshot.budget.hard.unit
    }
    case "context": {
      if (!isRecord(value)) return false
      return (
        value.warnAt === snapshot.context.warnAt &&
        value.forceAt === snapshot.context.forceAt &&
        value.action === snapshot.context.action
      )
    }
    default:
      return false
  }
}

/** Server reports the two budget keys as one `budget` entry in `applied`. */
function appliedServerKey(key: string): string {
  return key === "budgetSoft" || key === "budgetHard" ? "budget" : key
}

function describeSetting(snapshot: SettingsSnapshot, key: SettingKey): string {
  switch (key) {
    case "permissionsMode":
      return `permissions.mode ${snapshot.permissionsMode}`
    case "refineAfterAccept":
      return `refineAfterAccept ${snapshot.refineAfterAccept ? "on" : "off"}`
    case "mirrorTarget":
      return `mirror target ${snapshot.mirrorTarget}`
    case "mirrorModel":
      return `mirror model ${snapshot.mirrorModel ?? "inherit session model"}`
    case "orchestratorPersona":
      return `orchestrator persona ${
        snapshot.orchestratorPersona ? `${snapshot.orchestratorPersona.length} chars` : "cleared"
      }`
    case "subagentConcurrency":
      return `subagent concurrency ${snapshot.subagentConcurrency} running (total unlimited)`
    case "maxFixRounds":
      return `assess rework ceiling ${snapshot.maxFixRounds} round${snapshot.maxFixRounds === 1 ? "" : "s"} (0 = never rework)`
    case "disabledTools":
      return `blocked tools ${snapshot.disabledTools.length ? snapshot.disabledTools.join(", ") : "none"}`
    case "budgetSoft":
    case "budgetHard":
      return `budget soft ${fmtLimit(snapshot.budget.soft)} · hard ${fmtHardLimit(snapshot.budget.hard)}`
    case "context":
      return `context warn ${pct(snapshot.context.warnAt)} · force ${pct(
        snapshot.context.forceAt,
      )} · ${snapshot.context.action}`
  }
}

function settingsUnavailableMessage(runtime: Runtime): string {
  const detail = runtime.settingsError()
  return (
    `Server RPC (opencode-nightmare) is unavailable${detail ? `: ${clip(detail, 140)}` : "."}\n\n` +
    "Nothing was changed. The sidebar reports `unavailable` instead of inventing values. " +
    "Check that the server half (src/index.ts) is loaded and the host exposes client.rpc, then retry with refresh. " +
    "Settings are applied by the server only; the TUI never writes opencode.json.\n\n" +
    "Run /nightmare-about for the configuration/security notes."
  )
}

async function showSettingsUnavailable(runtime: Runtime): Promise<void> {
  try {
    await runtime.context.ui.dialog.alert({
      title: "Nightmare settings unavailable",
      message: settingsUnavailableMessage(runtime),
    })
  } catch {
    /* dialog unavailable */
  }
}

// ---------------------------------------------------------------- dialogs: settings (server-first, confirmed)

async function promptPositiveInt(
  runtime: Runtime,
  title: string,
  current: number | undefined,
): Promise<number | null> {
  const raw = await runtime.context.ui.dialog.prompt({
    title,
    value: current === undefined ? "" : String(current),
    placeholder: current === undefined ? "Currently off" : undefined,
  })
  if (raw === undefined) return null
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) {
    toast(runtime, `"${clip(text, 24)}" is not a positive integer — unchanged`, "warning")
    return null
  }
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n <= 0) {
    toast(runtime, "limit must be a positive integer — unchanged", "warning")
    return null
  }
  return n
}

async function promptReworkRounds(
  runtime: Runtime,
  title: string,
  current: number,
): Promise<number | null> {
  const raw = await runtime.context.ui.dialog.prompt({
    title,
    value: String(current),
  })
  if (raw === undefined) return null
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) {
    toast(runtime, `"${clip(text, 24)}" is not an integer — unchanged`, "warning")
    return null
  }
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < 0 || n > 10) {
    toast(runtime, "rework ceiling must be an integer 0..10 (0 = never rework) — unchanged", "warning")
    return null
  }
  return n
}

async function promptRatio(runtime: Runtime, title: string, current: number): Promise<number | null> {
  const raw = await runtime.context.ui.dialog.prompt({
    title,
    value: current.toFixed(2),
  })
  if (raw === undefined) return null
  const text = String(raw).trim()
  if (!text) {
    toast(runtime, "threshold must be 0..1 — unchanged", "warning")
    return null
  }
  const n = Number(text)
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    toast(runtime, "threshold must be 0..1 — unchanged", "warning")
    return null
  }
  return n
}

async function applySetting(
  runtime: Runtime,
  patch: Record<string, unknown>,
  key: SettingKey,
  sessionID: string | undefined,
  scope: SettingsScope = "session",
): Promise<boolean> {
  if (scope === "session" && (!sessionID || sessionID !== runtime.currentSessionID())) return false
  const rpc = runtime.rpc()
  if (!rpc || !rpc.settingsSet) {
    toast(runtime, "not applied — settings RPC unavailable; nothing was changed", "error")
    return false
  }
  const payload = {
    ...patch,
    scope,
    ...(scope === "session" && sessionID ? { sessionID } : {}),
  }
  let raw: unknown
  try {
    raw = await rpc.settingsSet(payload)
  } catch (err) {
    toast(runtime, `not confirmed — RPC error: ${clip(errorText(err), 100)} (refreshing server state)`, "error")
    await runtime.settings(true, sessionID, scope)
    return false
  }

  const reply = parseSettingsSetReply(raw)
  if (!reply.ok) {
    toast(runtime, `not applied — ${reply.error}`, "error")
    await runtime.settings(true, sessionID, scope)
    return false
  }

  const requested = Object.keys(patch)
  const appliedConfirmed = requested.every((name) =>
    reply.applied.includes(appliedServerKey(name)),
  )
  // Explicit rejection is a failure even if the old snapshot happens to look
  // like the request: show the server's reason, never "applied".
  const rejectedRequested = requested.filter((name) => {
    const serverKey = appliedServerKey(name)
    return reply.rejected.some((r) => r.includes(name) || r.includes(serverKey))
  })
  if (rejectedRequested.length > 0) {
    toast(runtime, `not applied — ${clip(reply.rejected.join("; "), 120)}`, "warning")
    await runtime.settings(true, sessionID, scope)
    return false
  }

  let final = reply.snapshot
  if (final && scope === "session") runtime.storeSettings(final, sessionID)
  if (!final) {
    // The server said "applied" but returned no snapshot. Re-read instead of
    // claiming a value we have not seen.
    final = await runtime.settings(true, sessionID, scope)
  }
  if (!final) {
    toast(runtime, "server replied without a readable snapshot — verify with refresh", "warning")
    return false
  }

  const mismatched = requested.filter((name) => !patchMatches(final, name, patch[name]))
  // New text settings are only successful when the server lists the exact key
  // in `applied` AND the snapshot agrees (no "snapshot coincidentally matches").
  const needsExplicitApplied = requested.some(
    (name) => name === "mirrorModel" || name === "orchestratorPersona",
  )
  if (!appliedConfirmed && (mismatched.length > 0 || needsExplicitApplied)) {
    const rejected = reply.rejected.length > 0 ? ` (rejected: ${clip(reply.rejected.join("; "), 80)})` : ""
    toast(runtime, `not confirmed by server: ${requested.join(", ")}${rejected}`, "warning")
    await runtime.settings(true, sessionID, scope)
    return false
  }

  // Global changes may alter this session's effective values (unless the
  // session has its own override), so refresh the sidebar cache too.
  if (scope === "global") await runtime.settings(true, sessionID, "session")

  const toolsNote =
    reply.toolsMissing.length > 0
      ? ` · server tool refresh missing: ${clip(reply.toolsMissing.join(", "), 70)} (restart may be needed)`
      : ""
  const prefix =
    scope === "global"
      ? mismatched.length > 0
        ? "global default applied with clamp"
        : !appliedConfirmed
          ? "global snapshot confirmed"
          : "global default saved (new sessions)"
      : mismatched.length > 0
        ? "server applied with clamp"
        : !appliedConfirmed
          ? "server snapshot confirmed"
          : "session applied"
  toast(
    runtime,
    `${describeSetting(final, key)} — ${prefix}${toolsNote}`,
    mismatched.length > 0 || toolsNote ? "warning" : "success",
  )
  if (sessionID) void runtime.status(sessionID, true)
  return true
}

export async function editSetting(
  runtime: Runtime,
  key: SettingKey,
  sessionID: string | undefined,
  scope: SettingsScope = "session",
): Promise<void> {
  const cfg = await runtime.settings(true, sessionID, scope)
  if (scope === "session" && sessionID !== runtime.currentSessionID()) return
  if (!cfg) {
    await showSettingsUnavailable(runtime)
    return
  }
  const dialog = runtime.context.ui.dialog

  if (key === "permissionsMode") {
    const value = await dialog.select<PermissionMode>({
      title: "permissions.mode (server-applied)",
      options: [
        {
          title: "sandbox — advisory warnings",
          value: "sandbox",
          description: "Warns on external tools; never blocks by itself. Server denylist still enforced.",
        },
        {
          title: "full — no ordinary-tool warnings",
          value: "full",
          description: "Skips ordinary-tool advisory warnings. The server denylist is still enforced and cannot be bypassed.",
        },
      ],
      current: cfg.permissionsMode,
    })
    if (value === "sandbox" || value === "full") {
      if (value === "full" && cfg.permissionsMode !== "full") {
        const proceed = await dialog.confirm({
          title: "Enable full permissions mode?",
          message:
            "Ordinary external-tool advisory warnings stop. The server denylist is still enforced and full cannot bypass it. Host permissions/sandbox remain authoritative.",
          label: { confirm: "enable full", cancel: "keep sandbox" },
        })
        if (proceed !== true) return
      }
      await applySetting(runtime, { permissionsMode: value }, "permissionsMode", sessionID, scope)
    }
    return
  }

  if (key === "refineAfterAccept") {
    const value = await dialog.select<boolean>({
      title: "refineAfterAccept (server-applied)",
      options: [
        {
          title: "on — one polish pass after clean accept",
          value: true,
          description: "Only when assessment has no findings and the budget verdict is ok.",
        },
        {
          title: "off — pass through directly",
          value: false,
          description: "No extra polish pass.",
        },
      ],
      current: cfg.refineAfterAccept,
    })
    if (value === true || value === false) {
      await applySetting(
        runtime,
        { refineAfterAccept: value },
        "refineAfterAccept",
        sessionID,
        scope,
      )
    }
    return
  }

  if (key === "mirrorTarget") {
    const value = await dialog.select<MirrorTarget>({
      title: "Mirror target (server-applied)",
      options: [
        { title: "persona — tone/identity summary", value: "persona" },
        { title: "prefs — preference key/values", value: "prefs" },
        { title: "both — persona + prefs", value: "both" },
      ],
      current: cfg.mirrorTarget,
    })
    if (value === "persona" || value === "prefs" || value === "both") {
      await applySetting(runtime, { mirrorTarget: value }, "mirrorTarget", sessionID, scope)
    }
    return
  }

  if (key === "mirrorModel") {
    const raw = await dialog.prompt({
      title: "mirror model — providerID/modelID (empty = inherit session model)",
      value: cfg.mirrorModel ?? "",
    })
    if (raw === undefined) return
    // Empty input is a real value here: the server clears it back to inherit.
    // No local validation copy — an invalid ref is rejected by the server and
    // its reason is shown by applySetting (never reported as applied).
    await applySetting(runtime, { mirrorModel: String(raw).trim() }, "mirrorModel", sessionID, scope)
    return
  }

  if (key === "orchestratorPersona") {
    // Show the current value as a shortened preview in the title; the input
    // starts empty so an unchanged submit can never resubmit a clipped text.
    // Whatever is typed is sent whole (no client-side truncation).
    const preview = cfg.orchestratorPersona ? clip(cfg.orchestratorPersona, 40) : "none"
    const raw = await dialog.prompt({
      title: `orchestrator persona — current: ${preview} (empty = clear; only the Orchestrator system prompt; ≤4000 chars, never truncated)`,
      value: "",
    })
    if (raw === undefined) return
    await applySetting(runtime, { orchestratorPersona: String(raw) }, "orchestratorPersona", sessionID, scope)
    return
  }

  if (key === "subagentConcurrency") {
    const n = await promptPositiveInt(
      runtime,
      "subagent concurrency — max RUNNING at once (1-5; total spawned is unlimited)",
      cfg.subagentConcurrency,
    )
    if (n === null) return
    await applySetting(runtime, { subagentConcurrency: n }, "subagentConcurrency", sessionID, scope)
    return
  }

  if (key === "maxFixRounds") {
    const n = await promptReworkRounds(
      runtime,
      "assess rework ceiling — max fix rounds before it stops and reports (0-10; 0 = never rework)",
      cfg.maxFixRounds,
    )
    if (n === null) return
    await applySetting(runtime, { maxFixRounds: n }, "maxFixRounds", sessionID, scope)
    return
  }

  if (key === "disabledTools") {
    // Prefer the server's registered-tool list so the user can toggle names
    // instead of retyping a comma-separated list. Any failure (old server,
    // missing RPC, empty list) falls back to manual entry unchanged.
    let names: string[] = []
    try {
      const raw = await runtime.rpc()?.toolsGet?.()
      if (isRecord(raw) && Array.isArray(raw.tools)) {
        const seen = new Set<string>()
        for (const item of raw.tools) {
          if (typeof item !== "string") continue
          const name = item.trim()
          if (name) seen.add(name)
        }
        names = [...seen].sort((a, b) => a.localeCompare(b))
      }
    } catch {
      names = []
    }
    if (names.length === 0) {
      const raw = await dialog.prompt({
        title: "blocked tools — comma-separated tool names (empty = allow all; default question)",
        value: cfg.disabledTools.join(", "),
      })
      if (raw === undefined) return
      const list = String(raw)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
      await applySetting(runtime, { disabledTools: list }, "disabledTools", sessionID, scope)
      return
    }
    const selected = new Set(cfg.disabledTools)
    for (;;) {
      const choice = await dialog.select<string>({
        title: `Blocked tools — select to toggle (${selected.size} blocked)`,
        options: [
          ...names.map((name) => ({
            title: `${selected.has(name) ? "✓" : "○"} ${name}`,
            value: `toggle:${name}`,
            description: selected.has(name)
              ? "blocked — the server refuses this tool before execution"
              : "allowed — not in the blocked list",
          })),
          {
            title: `Done — apply ${selected.size} blocked`,
            value: "done",
            description: "Apply this blocked-tools list to the server.",
          },
          {
            title: "Clear all — allow every tool",
            value: "clear",
            description: "Unblock every tool, then keep editing or choose Done.",
          },
          {
            title: "Cancel",
            value: "cancel",
            description: "Leave blocked tools unchanged.",
          },
        ],
      })
      if (choice === undefined || choice === "cancel") return
      if (choice === "clear") {
        selected.clear()
        continue
      }
      if (choice === "done") {
        await applySetting(runtime, { disabledTools: [...selected] }, "disabledTools", sessionID, scope)
        return
      }
      if (choice.startsWith("toggle:")) {
        const name = choice.slice("toggle:".length)
        if (selected.has(name)) selected.delete(name)
        else selected.add(name)
        continue
      }
      return
    }
  }

  if (key === "budgetSoft" || key === "budgetHard") {
    const currentTrack = key === "budgetSoft" ? cfg.budget.soft : cfg.budget.hard
    const limit = await promptPositiveInt(
      runtime,
      `${key} limit (positive integer)`,
      key === "budgetHard" && hardLimitOff(currentTrack) ? undefined : currentTrack.limit,
    )
    if (limit === null) return
    const unit = await dialog.select<BudgetUnit>({
      title: `${key} unit`,
      options: [
        {
          title: "tokens",
          value: "tokens",
          description: "Usage counter in tokens (unknown tool usage may be server-estimated).",
        },
        { title: "usd", value: "usd", description: "Usage counter in provider-reported USD." },
      ],
      current: currentTrack.unit,
    })
    if (unit !== "tokens" && unit !== "usd") return
    if (key === "budgetHard" && sessionID) {
      const live = runtime.cache.sessions[sessionID]?.snapshot
      const used = live?.budget.hard.used
      if (
        live &&
        used !== undefined &&
        live.budget.hard.unit === unit &&
        limit <= used
      ) {
        const proceed = await dialog.confirm({
          title: "Hard budget is already exceeded",
          message:
            `The last status snapshot shows ${hardLimitOff(live.budget.hard) ? fmtLimit({ limit: used, unit }) : fmtPair(
              used,
              live.budget.hard.limit,
              live.budget.hard.unit,
            )} used. Setting hard to ${fmtLimit({
              limit,
              unit,
            })} means used >= limit: the server marks this session killed and blocks further tool calls. Apply?`,
          label: { confirm: "apply hard limit", cancel: "cancel" },
        })
        if (proceed !== true) return
      }
    }
    const patch = { [key]: { limit, unit } }
    await applySetting(runtime, patch, key, sessionID, scope)
    return
  }

  if (key === "context") {
    const warnAt = await promptRatio(
      runtime,
      "context warnAt (0..1; e.g. 0.70)",
      cfg.context.warnAt,
    )
    if (warnAt === null) return
    const forceAtRaw = await promptRatio(
      runtime,
      "context forceAt (0..1; must be >= warnAt)",
      cfg.context.forceAt,
    )
    if (forceAtRaw === null) return
    const forceAt = Math.max(forceAtRaw, warnAt)
    const action = await dialog.select<ContextAction>({
      title: "context threshold action (server-applied)",
      options: [
        {
          title: "ask — notice only",
          value: "ask",
          description: "The host has no confirm prompt; this only records a warning/notice.",
        },
        {
          title: "compact — host compact when forced",
          value: "compact",
          description: "Server asks the host to compact at forceAt; if the host lacks compact, it falls back to a notice.",
        },
      ],
      current: cfg.context.action,
    })
    if (action !== "ask" && action !== "compact") return
    await applySetting(runtime, { context: { warnAt, forceAt, action } }, "context", sessionID, scope)
  }
}

export async function openSettingsDialog(
  runtime: Runtime,
  sessionID?: string,
  scope: SettingsScope = "session",
): Promise<void> {
  const sid = sessionID ?? runtime.currentSessionID()
  if (scope === "session" && !sid) {
    toast(runtime, "no active session — open a session to edit its settings", "info")
    return
  }
  let current = await runtime.settings(true, sid, scope)
  if (!current) {
    await showSettingsUnavailable(runtime)
    return
  }
  const dialog = runtime.context.ui.dialog
  while (scope === "global" || runtime.currentSessionID() === sid) {
    const area = await dialog.select<string>({
      title:
        scope === "global"
          ? "Nightmare · Global defaults (saved)"
          : "Nightmare · This session only",
      options: [
        {
          title: `Permissions · ${current.permissionsMode}`,
          value: "permissionsMode",
          description: "sandbox = advisory warnings; full = no ordinary-tool warnings. Denylist always enforced.",
        },
        {
          title: `Budget soft · ${fmtLimit(current.budget.soft)}`,
          value: "budgetSoft",
          description: "Warn-only threshold. Never blocks.",
        },
        {
          title: `Budget hard · ${fmtHardLimit(current.budget.hard)}`,
          value: "budgetHard",
          description: "Blocking threshold. Once used >= limit, the session is killed for tool calls.",
        },
        {
          title: `Context · warn ${pct(current.context.warnAt)} · force ${pct(
            current.context.forceAt,
          )} · ${current.context.action}`,
          value: "context",
          description: "Gate thresholds. ask has no host confirm; compact needs host support.",
        },
        {
          title: `Mirror target · ${current.mirrorTarget}`,
          value: "mirrorTarget",
          description: "Server-side Mirror target. The TUI does not run Mirror.",
        },
        {
          title: `Mirror model · ${current.mirrorModel ?? "inherit session"}`,
          value: "mirrorModel",
          description:
            "providerID/modelID used only by Mirror. Empty = inherit the session model. Applied by the server.",
        },
        {
          title: `Orchestrator persona · ${
            current.orchestratorPersona ? clip(current.orchestratorPersona, 40) : "none"
          }`,
          value: "orchestratorPersona",
          description:
            "Injected only into the Orchestrator agent's system prompt. ≤4000 chars, never truncated; empty clears.",
        },
        {
          title: `Subagent concurrency · ${current.subagentConcurrency} running`,
          value: "subagentConcurrency",
          description:
            "Max subagents RUNNING at once (1-5). This is concurrency, not a total cap: keep spawning as slots free.",
        },
        {
          title: `Assess rework ceiling · ${current.maxFixRounds} round${
            current.maxFixRounds === 1 ? "" : "s"
          }`,
          value: "maxFixRounds",
          description:
            "How many fix rounds the Assesser may request before it stops and reports honestly (0-10; 0 = never rework). Applies per session unless saved globally.",
        },
        {
          title: `Blocked tools · ${current.disabledTools.length ? current.disabledTools.join(", ") : "none"}`,
          value: "disabledTools",
          description:
            "Selectable checklist of server tools: toggle each name, clear all, then apply. Tools refused before execution. Default question (waits for human input, breaks unattended runs). Empty = allow all.",
        },
        {
          title: `Refine after accept · ${current.refineAfterAccept ? "on" : "off"}`,
          value: "refineAfterAccept",
          description: "One polish pass after a clean accept when the budget is ok.",
        },
        {
          title: "About / security & config",
          value: "about",
          description: "What is live, what is advisory, privacy, and restart semantics.",
        },
        {
          title: "Refresh from server",
          value: "refresh",
          description: "Re-read status + settings via RPC.",
        },
      ],
    })
    if (area === undefined || (scope === "session" && runtime.currentSessionID() !== sid)) return
    if (area === "about") {
      try {
        await dialog.alert({ title: "Nightmare · configuration and security", message: aboutMessage() })
      } catch {
        /* dialog unavailable */
      }
      continue
    }
    if (area === "refresh") {
      await refreshCurrent(runtime, sid)
      current = await runtime.settings(true, sid, scope)
      if (!current) return
      continue
    }
    await editSetting(runtime, area as SettingKey, sid, scope)
    current = await runtime.settings(true, sid, scope)
    if (!current) return
  }
}
