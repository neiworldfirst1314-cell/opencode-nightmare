import type { StatusSnapshot } from "../settings-rpc.js"
import { rpcFailure } from "./decode.js"
import {
  isRecord,
  clip,
  shortSid,
  errorText,
  fmtInt,
  fmtUsdPrecise,
  fmtLimit,
  fmtHardLimit,
  hardLimitOff,
  pct,
  budgetLineText,
  hostUsageText,
  clockLabel,
} from "./format.js"
import type { Runtime } from "./runtime.js"
import { toast } from "./feedback.js"

export async function openQuotaDialog(runtime: Runtime): Promise<void> {
  const rpc = runtime.rpc()
  if (!rpc || !rpc.quotaGet) {
    toast(runtime, "quota report unavailable — server RPC has no quota.get", "error")
    return
  }
  try {
    const raw = await rpc.quotaGet({})
    const report =
      isRecord(raw) && typeof raw.report === "string"
        ? raw.report
        : isRecord(raw) && raw.ok === false
          ? rpcFailure(raw)
          : "no readable quota report returned by the server"
    await runtime.context.ui.dialog.alert({
      title: "Nightmare · quota / balance (read-only)",
      message: report,
    })
  } catch (err) {
    toast(runtime, `quota report failed: ${clip(errorText(err), 100)}`, "error")
  }
}

export function aboutMessage(): string {
  return (
    "Nightmare TUI — configuration and security\n\n" +
    "• Two scopes. Session settings apply to the current conversation only (in-memory, not persisted). " +
    "Global settings (opened by /nightmare_settings_global) are the persisted defaults every NEW session inherits; " +
    "a session without its own override also follows global changes immediately.\n" +
    "• Session edits never write nightmare.config.json. Global edits persist there; restart reloads them. The TUI never writes opencode.json.\n" +
    "• Editable here: permissions.mode, refineAfterAccept, mirror target, mirror model, orchestrator persona, subagent concurrency, blocked tools, budget soft/hard, context thresholds/action. " +
    "Other keys (autoCommit, repo limits, profileAutoCollect, testflight) stay in nightmare.config.json and are not changed by the TUI.\n" +
    "• mirror model is \"providerID/modelID\" used only by Mirror; empty inherits the session model. " +
    "orchestrator persona is injected only into the Orchestrator agent's system prompt (≤4000 chars; over-limit is rejected, never truncated; empty clears).\n" +
    "• Every change is verified against the server's returned snapshot. If the server clamps a value, the sidebar and toast show the server's final value.\n" +
    "• permissions.mode sandbox: advisory warnings for external tools. full: no ordinary-tool warnings. " +
    "The server denylist is enforced in both modes and full cannot bypass it. Host permissions/sandbox remain authoritative.\n" +
    "• budget.soft is warn-only and never blocks. budget.hard blocks the session once used >= limit.\n" +
    "• context ask has no host confirm dialog; compact only works when the host exposes compaction, otherwise it falls back to a notice.\n" +
    "• Mirror runs server-side. This TUI only displays status and selects the target/model. It never creates sessions, prompts models, parses summaries, or writes profiles.\n" +
    "• Privacy: no transcripts, tool output, credentials, or full paths are rendered; session ids are shown as the last 4 characters.\n" +
    "• No timers or polling: data refreshes on mount, on typed server events, and when you click refresh."
  )
}

function statusReport(runtime: Runtime, sessionID: string, snapshot: StatusSnapshot | null): string {
  const lines: string[] = []
  let title = ""
  let runState = "?"
  try {
    title = String(runtime.context.data.session.get(sessionID)?.title ?? "").replace(/\s+/g, " ").trim()
    runState = runtime.context.data.session.status(sessionID)
  } catch {
    /* TUI cache unavailable */
  }
  const cache = runtime.cache.sessions[sessionID]
  const fresh = cache?.phase === "ready"
  lines.push(
    `Session ${shortSid(sessionID)}${title ? ` · ${clip(title, 70)}` : ""} · ${runState} · ${
      fresh ? "live" : cache?.snapshot ? "stale" : "unavailable"
    }`,
  )
  if (!snapshot) {
    lines.push(
      `Server RPC: unavailable${cache?.error ? ` (${clip(cache.error, 120)})` : ""}. No live budget/clock/mirror values.`,
    )
    // Host usage does not depend on the plugin RPC — show it when available.
    lines.push(hostUsageText(cache?.host ?? null))
  } else {
    const s = snapshot
    lines.push(budgetLineText("Budget soft (warn-only)", s.budget.soft))
    lines.push(hardLimitOff(s.budget.hard) ? "Budget hard: off" : budgetLineText("Budget hard (blocking)", s.budget.hard))
    lines.push(
      `Context gate: warn ${pct(s.context.warnAt)}, force ${pct(s.context.forceAt)}, action ${s.context.action}`,
    )
    if (s.context.action === "compact") {
      lines.push("Context action note: compact needs host support; the server falls back to a notice if unavailable.")
    }
    const host = cache?.host ?? s.cumulative
    const source = host ? "host" : s.usage.source
    lines.push(
      source === "host"
        ? "Usage source: host (cumulative session totals)"
        : source === "estimate"
          ? "Usage source: est. fallback counters (host totals unavailable)"
          : "Usage source: none (no host data yet — unknown, not 0)",
    )
    lines.push(hostUsageText(host))
    if (s.subtree.tokens || s.subtree.usd) {
      lines.push(`Subagents: ${fmtInt(s.subtree.tokens)} tok · ${fmtUsdPrecise(s.subtree.usd)}`)
    }
    if (source === "estimate") {
      lines.push(
        `Fallback counters: ${fmtInt(s.usage.tokens)} tokens, $${s.usage.usd.toFixed(4)} usd (approx.)`,
      )
    }
    lines.push(`Compacts (successful): ${fmtInt(s.usage.compacts)}`)
    if (s.modelsSource === "none") {
      lines.push(
        "Models: no model data — the host did not provide a session-history scan (modelsSource none; never shown as 0)",
      )
    } else if (s.models.length === 0) {
      lines.push("Models: no model data (host scan returned no assistant messages)")
    } else {
      lines.push(
        `Models (per-model usage${s.modelsAt !== null ? `, scanned ${new Date(s.modelsAt).toLocaleTimeString("en-US", { hour12: false })}` : ""}):`,
      )
      for (const m of s.models) {
        lines.push(
          `  ${m.providerID}/${m.modelID}: ${fmtInt(m.total)} tok · ${fmtUsdPrecise(m.usd)} · ${fmtInt(
            m.messages,
          )} messages`,
        )
      }
    }
    lines.push(`Clock: ${clockLabel(s.clock)}${s.clock.overdue || s.clock.remainingMs < 0 ? " (report-only; does not stop tasks)" : ""}`)
    lines.push(
      s.todo
        ? `Todo: ${fmtInt(s.todo.done)}/${fmtInt(s.todo.total)} done${s.todo.cleared ? " (cleared)" : ""}`
        : "Todo: unavailable (todo store unreadable)",
    )
    lines.push(
      `Mirror (server-side): ${s.mirror.state}${s.mirror.note ? ` — ${clip(s.mirror.note, 140)}` : ""}`,
    )
    lines.push(
      s.disabled
        ? "Plugin (this session): off — budget/context/disabledTools and Mirror are skipped; the destructive-command denylist is still enforced. Toggle via the sidebar `plugin` row."
        : "Plugin (this session): on. Toggle via the sidebar `plugin` row.",
    )
  }
  const cfg = runtime.settingsSnapshot(sessionID)
  if (cfg) {
    lines.push(
      `Settings (live server): permissions ${cfg.permissionsMode}, refine ${
        cfg.refineAfterAccept ? "on" : "off"
      }, mirror target ${cfg.mirrorTarget}, mirror model ${
        cfg.mirrorModel ?? "inherit session"
      }, orchestrator persona ${
        cfg.orchestratorPersona ? `${cfg.orchestratorPersona.length} chars` : "none"
      }, subagent concurrency ${cfg.subagentConcurrency} running (total unlimited), assess rework ceiling ${
        cfg.maxFixRounds
      } round${cfg.maxFixRounds === 1 ? "" : "s"}, blocked tools ${
        cfg.disabledTools.length ? cfg.disabledTools.join(", ") : "none"
      }; budget soft ${fmtLimit(
        cfg.budget.soft,
      )}, hard ${fmtHardLimit(cfg.budget.hard)}; context ${pct(cfg.context.warnAt)}/${pct(
        cfg.context.forceAt,
      )} ${cfg.context.action}`,
    )
  } else {
    lines.push(`Settings (live server): unavailable${runtime.settingsError(sessionID) ? ` — ${clip(runtime.settingsError(sessionID), 120)}` : ""}`)
  }
  if (cache?.fetchedAt) {
    const d = new Date(cache.fetchedAt)
    lines.push(`As of ${d.toLocaleTimeString("en-US", { hour12: false })} (RPC read only on mount/refresh/events)`)
  }
  lines.push("Read-only report. Edit via /nightmare-settings; sidebar rows are clickable.")
  return lines.join("\n")
}

export async function openStatusDialog(runtime: Runtime): Promise<void> {
  const sid = runtime.currentSessionID()
  if (!sid) {
    toast(runtime, "no active session — open a session to read Nightmare status", "info")
    return
  }
  const [fetched] = await Promise.all([runtime.status(sid, true), runtime.settings(true, sid)])
  if (runtime.currentSessionID() !== sid) return
  const snapshot = fetched ?? runtime.cache.sessions[sid]?.snapshot ?? null
  try {
    await runtime.context.ui.dialog.alert({
      title: `Nightmare status · ${shortSid(sid)}`,
      message: statusReport(runtime, sid, snapshot),
    })
  } catch {
    /* dialog unavailable */
  }
}
