import type { Plugin } from "@opencode/plugin/tui"
import type { RGBA } from "@opentui/core"
import type { CumulativeUsageSnapshot, StatusSnapshot } from "../settings-rpc.js"
import type { BudgetUnit, Color, ForkView, Limit, ThemeView } from "./types.js"

export function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

export function clip(text: unknown, max: number): string {
  // Display clipping also collapses newlines/tabs so a server error can never
  // add lines to a one-line sidebar row or toast. Session-like ids and obvious
  // credential shapes are shortened/redacted here too, so a forwarded RPC
  // error cannot print a full id or secret.
  const collapsed = String(text ?? "").replace(/\s+/g, " ").trim()
  const redacted = collapsed
    .replace(/\bses[_-][A-Za-z0-9_-]{4,}\b/g, (id) => `…${id.slice(-4)}`)
    .replace(
      /\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:token|secret|api[_-]?key)\s*[:=]\s*\S+)/gi,
      "[redacted]",
    )
  if (redacted.length <= max) return redacted
  const chars = Array.from(redacted)
  return chars.length <= max ? redacted : `${chars.slice(0, Math.max(1, max - 1)).join("")}…`
}

export function shortSid(sessionID: string): string {
  const s = String(sessionID ?? "")
  return s ? `…${s.slice(-4)}` : "…"
}

/** Short run id for narrow rows (`run_mxk…2rg2`). */
export function shortRunID(runID: string): string {
  const s = String(runID ?? "")
  if (s.length <= 10) return s
  return `${s.slice(0, 7)}…${s.slice(-4)}`
}

/** ISO time → `MM-DD HH:MM`; unparseable input is reported as unknown. */
export function fmtForkTime(iso: string | null): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const p = (n: number): string => String(n).padStart(2, "0")
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Full tree text for the dialog (indented by relative depth). */
export function forkTreeText(view: ForkView): string {
  const lines: string[] = []
  const f = view.fork
  lines.push(
    f.hasFork
      ? `fork: ${fmtForkTime(f.takenAt) || "time unknown"} · todo ${fmtInt(f.todoDone)}/${fmtInt(f.todoTotal)} · ${compactNumber(f.tokens)} tok · ${fmtUsd(f.usd)}`
      : "fork: not forked",
  )
  if (f.runID) lines.push(`run: ${f.stage ?? "?"} · ${shortRunID(f.runID)}`)
  if (f.truncated) lines.push("snapshot: truncated (todo/config over the cap)")
  lines.push("")
  const base = view.tree.length > 0 ? Math.min(0, ...view.tree.map((n) => n.depth)) : 0
  for (const node of view.tree) {
    const indent = "  ".repeat(Math.max(0, node.depth - base))
    const marks = [
      node.current ? "← current" : "",
      node.forkSessionID ? "fork" : "",
      node.subagent ? "subagent" : "",
    ].filter(Boolean).join(" · ")
    lines.push(`${indent}${node.short} ${node.title || "(untitled)"}${marks ? `  [${marks}]` : ""}`)
  }
  if (view.truncated) lines.push("… tree truncated (50 nodes)")
  if (view.note) lines.push("", view.note)
  return lines.join("\n")
}

export function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === "string" && err) return err
  return "RPC call failed"
}

export function fmtInt(n: number): string {
  return Number.isFinite(n) ? Math.floor(n).toLocaleString("en-US") : "?"
}

export function compactNumber(n: number): string {
  if (!Number.isFinite(n)) return "?"
  const abs = Math.abs(n)
  const fmt = (v: number, suffix: string): string => {
    const s = v >= 100 ? v.toFixed(0) : v.toFixed(1)
    return `${s.replace(/\.0$/, "")}${suffix}`
  }
  if (abs >= 1_000_000_000) return fmt(n / 1_000_000_000, "b")
  if (abs >= 1_000_000) return fmt(n / 1_000_000, "m")
  if (abs >= 1_000) return fmt(n / 1_000, "k")
  return String(Math.round(n))
}

function fmtUsd(n: number): string {
  if (!Number.isFinite(n)) return "$?"
  if (Math.abs(n) >= 1000) return `$${compactNumber(n)}`
  if (Math.abs(n) >= 10) return `$${n.toFixed(0)}`
  return `$${n.toFixed(2)}`
}

/** Cost row precision: host costs are often $0.0004, which fmtUsd rounds to $0.00. */
export function fmtUsdPrecise(n: number): string {
  if (!Number.isFinite(n)) return "$?"
  const abs = Math.abs(n)
  if (abs >= 10) return `$${n.toFixed(2)}`
  if (abs >= 0.01) return `$${n.toFixed(4)}`
  if (abs === 0) return "$0"
  return `$${n.toFixed(6)}`
}

export function fmtPair(used: number, limit: number, unit: BudgetUnit): string {
  if (unit === "usd") return `${fmtUsd(used)}/${fmtUsd(limit)}`
  return `${compactNumber(used)}/${compactNumber(limit)} tok`
}

export function fmtLimit(track: Limit): string {
  return track.unit === "usd" ? fmtUsd(track.limit) : `${compactNumber(track.limit)} tokens`
}

/** Legacy configurations use this sentinel for an unset hard cap. */
export function hardLimitOff(track: Limit): boolean {
  return track.limit === Number.MAX_SAFE_INTEGER
}

export function fmtHardLimit(track: Limit): string {
  return hardLimitOff(track) ? "off" : fmtLimit(track)
}

export function pct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`
}

function ratioOf(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0
  // Keep the true over-budget ratio for text reports; bar() clamps to 0..1.
  return Math.max(0, used / limit)
}

function bar(ratio: number, width: number): string {
  const clamped = Math.max(0, Math.min(1, ratio))
  const filled = Math.round(clamped * width)
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`
}

type BudgetTrackView = {
  used: number
  limit: number
  unit: BudgetUnit
  exceeded: boolean
  known: boolean
  source: "host" | "estimate" | "none"
}

function fmtLimitOnly(track: BudgetTrackView): string {
  return track.unit === "usd" ? fmtUsd(track.limit) : `${compactNumber(track.limit)} tok`
}

/**
 * Budget row value. Unknown usage renders "—" (NOT "0"): no host data yet is
 * different from a measured zero. Estimated fallback is marked "est".
 */
export function fmtBudgetValue(track: BudgetTrackView, width: number): string {
  if (!track.known) return `—/${fmtLimitOnly(track)} (no data)`
  const suffix = track.source === "estimate" ? " est" : ""
  return `${bar(ratioOf(track.used, track.limit), width)} ${fmtPair(track.used, track.limit, track.unit)}${suffix}`.trim()
}

/** Status-dialog budget line: unknown is "— (no usage data yet)", never 0. */
export function budgetLineText(label: string, track: BudgetTrackView): string {
  if (!track.known) {
    return `${label}: — / ${fmtLimitOnly(track)} (no usage data yet — unknown, not 0)`
  }
  const suffix = track.source === "estimate" ? " · est." : " · host"
  return `${label}: ${fmtPair(track.used, track.limit, track.unit)} (${pct(
    ratioOf(track.used, track.limit),
  )})${suffix}${track.exceeded ? " — exceeded" : ""}`
}

/** Status-dialog host token line (bucket breakdown; "—" is unknown, not 0). */
export function hostUsageText(host: CumulativeUsageSnapshot | null): string {
  if (!host) return "Host tokens: — (host has not reported; not the same as 0)"
  const t = host.tokens
  return `Host tokens: ${fmtInt(host.total)} total (input ${fmtInt(t.input)}, output ${fmtInt(
    t.output,
  )}, reasoning ${fmtInt(t.reasoning)}, cache read ${fmtInt(t.cache.read)}, cache write ${fmtInt(
    t.cache.write,
  )}) · cost $${host.cost.toFixed(6)}`
}

/** Sidebar usage row: host tokens + cost are primary; never a bare "$0.00". */
export function usageRowValue(
  host: CumulativeUsageSnapshot | null,
  snap: StatusSnapshot | null,
  compact: boolean,
): string {
  if (host) {
    const total = compactNumber(host.total + (snap?.subtree.tokens ?? 0))
    const cost = fmtUsdPrecise(host.cost + (snap?.subtree.usd ?? 0))
    return `${total} tok · ${cost}`
  }
  if (snap?.usage.source === "estimate" && snap.usage.known) {
    const value = `est. ${compactNumber(snap.usage.tokens)} tok`
    return compact ? value : `${value} · ${fmtUsdPrecise(snap.usage.usd)}`
  }
  return "host —"
}

function fmtDuration(ms: number): string {
  const totalSec = Math.floor(Math.abs(ms) / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return `${totalMin}m`
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  if (hours < 24) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const rest = hours % 24
  return rest > 0 ? `${days}d${rest}h` : `${days}d`
}

export function clockLabel(clock: StatusSnapshot["clock"]): string {
  if (!clock.exists) return "none"
  const overdue = clock.overdue || clock.remainingMs < 0
  return overdue
    ? `overdue ${fmtDuration(clock.remainingMs)}`
    : `in ${fmtDuration(clock.remainingMs)}`
}

export function clockColor(clock: StatusSnapshot["clock"], theme: ThemeView): Color {
  if (!clock.exists) return theme.muted
  return clock.overdue || clock.remainingMs < 0 ? theme.warning : theme.text
}

export function mirrorColor(state: string, theme: ThemeView): Color {
  // Mirror is best-effort and never blocks the main task: failed/running are
  // warnings, not fatal errors.
  if (state === "failed" || state === "running") return theme.warning
  if (state === "ok") return theme.success
  return theme.muted
}

function colorOf(v: unknown): Color {
  if (typeof v === "string" && v) return v
  if (
    isRecord(v) &&
    typeof v.r === "number" &&
    typeof v.g === "number" &&
    typeof v.b === "number"
  ) {
    return v as unknown as RGBA
  }
  return undefined
}

/** Host theme is an external shape; read only fields used here, defensively. */
export function themeView(theme: Plugin.Context["theme"]): ThemeView {
  const t = theme as unknown as {
    text?: {
      base?: unknown
      muted?: unknown
      feedback?: {
        success?: { base?: unknown }
        warning?: { base?: unknown }
        error?: { base?: unknown }
      }
    }
    background?: { raised?: { high?: unknown; base?: unknown } }
    warning?: unknown
    error?: unknown
  } | null
  return {
    text: colorOf(t?.text?.base),
    muted: colorOf(t?.text?.muted),
    success: colorOf(t?.text?.feedback?.success?.base),
    warning: colorOf(t?.warning) ?? colorOf(t?.text?.feedback?.warning?.base),
    error: colorOf(t?.error) ?? colorOf(t?.text?.feedback?.error?.base),
    hover: colorOf(t?.background?.raised?.high) ?? colorOf(t?.background?.raised?.base),
  }
}
