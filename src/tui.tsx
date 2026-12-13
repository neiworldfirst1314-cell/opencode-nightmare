// opencode-nightmare — TUI lane: terminal sidebar + live server settings.
//
// Load: OpenCode v2 discovers `tui.tsx` next to `index.ts` inside the plugin
// `src` directory (the host scans that directory; it does NOT resolve package
// exports for plugin discovery). Server tools stay in `.` (`src/index.ts`);
// this file owns ONLY the terminal UI and never touches server business logic.
//
// Design (rewritten; the previous wall-of-text overlay is gone):
// - Compact, themed, row-oriented sidebar sized for the host's 42-column
//   sidebar. Labels are muted, values right-aligned and truncated by layout,
//   not by a fixed 100-char clip. Width is measured (ref + onSizeChange) and a
//   compact mode keeps narrow sidebars free of hard truncation.
// - Rows are clickable (mouse hover + click, with a text-selection guard):
//   header/settings -> settings dialog, budget/context -> editors, clock ->
//   clear deadline, mirror -> target picker, refresh -> re-read RPC.
// - Every server-owned number comes from the `opencode-nightmare` RPC. There
//   are NO local defaults pretending to be live values. Until the first
//   `status.get` answers, the sidebar says it is waiting / unavailable.
// - `settings.get` / `settings.set` are server-first. A change is only
//   reported as applied when the server's envelope lists the requested key in
//   `applied`, and the returned snapshot is re-checked. Clamped values are
//   shown as the server's final value (never silently kept as the request).
//   There is no durable overlay store: the previous overlay could display
//   values the server never accepted, which is exactly what this rewrite
//   removes. Session settings are in-memory overrides for one session; global
//   settings (/nightmare_settings_global) are persisted by the server to
//   nightmare.config.json. The TUI never edits opencode.json.
// - Honest labels: host cumulative usage (session.get / session.usage.updated)
//   is the primary number (`host N tok · $cost`), including existing history
//   before any new event. The legacy counter fallback is marked `est.`; no host
//   data renders `host —` (unknown is never a measured 0). Soft budget is
//   warn-only; hard is blocking, and an unknown reading never blocks.
// - Mirror is server-side. This file displays its status + target and never
//   creates sessions, prompts models, parses/apply summaries, or triggers it.
// - No timers, no polling. Initial fetch on mount/session change, event-driven
//   refreshes from typed host events, and explicit user refresh only.
// - Lifecycle strictly uses the v2.0.26 TUI types: `Plugin.define({setup})`,
//   `slot({append:"sidebar.content"})`, `storage.memory`, `ui.dialog`,
//   `keymap.layer`, `data.on`. Setup returns one cleanup for slots/events.
// - Privacy: no transcripts, tool output, credentials, or full paths; session
//   ids are shortened to the last 4 characters; titles are host data and are
//   truncated by layout.
import { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import type { BoxRenderable, RGBA } from "@opentui/core"
import type { Rpc } from "@opencode/plugin/rpc"
import { createEffect, createSignal, onMount } from "solid-js"
import type { CumulativeUsageSnapshot, SettingsSnapshot, StatusSnapshot } from "./settings-rpc.js"
import { liveQuotaRows, quotaSidebarRows } from "./quota-rows.js"
import { sessionTokens } from "./subtree-usage.js"

// ---------------------------------------------------------------- local types

type PermissionMode = "sandbox" | "full"
type BudgetUnit = "tokens" | "usd"
type ContextAction = "ask" | "compact"
type MirrorTarget = "persona" | "prefs" | "both"
type SettingsScope = "session" | "global"
type SettingKey =
  | "permissionsMode"
  | "refineAfterAccept"
  | "mirrorTarget"
  | "mirrorModel"
  | "orchestratorPersona"
  | "subagentConcurrency"
  | "maxFixRounds"
  | "disabledTools"
  | "budgetSoft"
  | "budgetHard"
  | "context"
type ModelUsage = StatusSnapshot["models"][number]
type Phase = "idle" | "loading" | "ready" | "error"
type Color = string | RGBA | undefined

/**
 * Read-only fork/session-structure view (mirrors the server's `fork.view`
 * payload; declared locally so the TUI bundle never imports server runtime).
 */
interface ForkTreeNode {
  id: string
  short: string
  title: string
  parentID: string | null
  forkSessionID: string | null
  depth: number
  current: boolean
  subagent: boolean
}
interface ForkView {
  sessionID: string
  isSubagent: boolean
  parentID: string | null
  fork: {
    hasFork: boolean
    runID: string | null
    stage: string | null
    takenAt: string | null
    todoTotal: number
    todoDone: number
    tokens: number
    usd: number
    truncated: boolean
  }
  tree: ForkTreeNode[]
  truncated: boolean
  note: string
}
interface ForkCacheEntry {
  phase: Phase
  view: ForkView | null
  error: string
  at: number
}

interface SessionCache {
  phase: Phase
  snapshot: StatusSnapshot | null
  error: string
  /** Host cumulative tokens/cost (session.get or session.usage.updated). null = unknown, NOT 0. */
  host: CumulativeUsageSnapshot | null
  /** Last read attempt (used for rate limiting). */
  at: number
  /** Last successful snapshot time (shown as "as of"; stays put on errors). */
  fetchedAt: number
}

interface SettingsCache {
  phase: Phase
  snapshot: SettingsSnapshot | null
  error: string
  at: number
  /** Effective-settings owner: session id ("" = global scope). */
  sid: string
  scope: SettingsScope
}

/**
 * Quota cache for the right rail. Mirrors the subset of `QuotaStateSummary`
 * the rows need; declared locally so the TUI bundle never imports server
 * runtime (node:fs/os/path). Provider lists come from `quota.get {json:true}`.
 */
interface QuotaProviderView {
  providerId: string
  ageMs: number | null
  entries: { value?: string; percentRemaining?: number; resultType?: string }[]
}
interface QuotaStateView {
  exists: boolean
  providers: QuotaProviderView[]
  /** Live provider /usage rows from `quota.get {json:true}` (server-probed). */
  live?: QuotaLiveView[]
}

/** Structural subset of QuotaLiveProvider; numbers stay exact, nothing is invented. */
interface QuotaLiveView {
  providerId: string
  ok: boolean
  remaining?: number
  balance?: number
  unit?: string
  plan?: string
  weekly?: { used?: number; limit?: number }
  monthly?: { used?: number; limit?: number }
  today?: { cost?: number }
  error?: string
}
interface QuotaCache {
  phase: Phase
  state: QuotaStateView | null
  error: string
  /** Last read attempt (rate-limited like status). */
  at: number
}

interface TuiCache {
  sessions: Record<string, SessionCache>
  settings: SettingsCache
  quota: QuotaCache
  /** Fork/session-structure view per session (`fork.view`). */
  forks: Record<string, ForkCacheEntry>
}

interface Limit {
  limit: number
  unit: BudgetUnit
}

interface SettingsSetReply {
  ok: boolean
  applied: string[]
  rejected: string[]
  toolsMissing: string[]
  snapshot: SettingsSnapshot | null
  error: string
}

interface RpcApi {
  statusGet: (sessionID: string) => Promise<unknown>
  /** Optional capabilities: absence is reported as unavailable, not faked. */
  forkView: ((sessionID: string) => Promise<unknown>) | null
  settingsGet: ((input?: unknown) => Promise<unknown>) | null
  settingsSet: ((patch: Record<string, unknown>) => Promise<unknown>) | null
  sessionSet: ((sessionID: string, disabled: boolean) => Promise<unknown>) | null
  clockClear: ((sessionID: string) => Promise<unknown>) | null
  toolsGet: (() => Promise<unknown>) | null
  budgetReset: ((sessionID: string) => Promise<unknown>) | null
  quotaGet: ((input?: { provider?: string; json?: boolean }) => Promise<unknown>) | null
}

interface ThemeView {
  text: Color
  muted: Color
  success: Color
  warning: Color
  error: Color
  hover: Color
}

const STATUS_REFRESH_MIN_MS = 1200
const SETTINGS_FRESH_MS = 3000
/** The quota cache is refreshed by the quota plugin itself; poll it rarely. */
const QUOTA_REFRESH_MIN_MS = 30000
const MAX_SESSION_CACHE = 32
/** Sidebar keeps the first N models (server order is already total-desc). */
const MODELS_SHOWN = 4

function emptyCache(): TuiCache {
  return {
    sessions: {},
    settings: { phase: "idle", snapshot: null, error: "", at: 0, sid: "", scope: "session" },
    quota: { phase: "idle", state: null, error: "", at: 0 },
    forks: {},
  }
}

// ---------------------------------------------------------------- RPC contract (local subset; no server runtime imports)
//
// Same id + method names as the server lane (`src/settings-rpc.ts`), declared
// locally so this file never pulls server runtime (node builtins, usage,
// budget, clock) into the TUI bundle. Type-only imports above are erased.
// When the server lane has registered its handlers, calls succeed; otherwise
// they reject and every surface degrades to an explicit unavailable state.

const NIGHTMARE_RPC = {
  id: "opencode-nightmare",
  methods: {
    "settings.get": {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          scope: { type: "string", enum: ["session", "global"] },
        },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    "settings.set": {
      input: { type: "object" },
      output: { type: "object" },
    },
    "status.get": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // Read-only fork snapshot + host session tree (sidebar "Fork" section).
    "fork.view": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // Per-session plugin switch (server-first; the reply must echo the value).
    "session.set": {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          disabled: { type: "boolean" },
        },
        required: ["disabled"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    "clock.clear": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // Registered tool names for the blocked-tools checklist.
    "tools.list": {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object" },
    },
    // Clears this session's usage counter/baseline + sticky hard-kill marker.
    "budget.reset": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    "quota.get": {
      input: {
        type: "object",
        properties: { provider: { type: "string" }, json: { type: "boolean" } },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

/** Null when the host has no `client.rpc` or the shape differs — callers label unavailable. */
function rpcOf(context: Plugin.Context): RpcApi | null {
  try {
    const client = context.client as unknown as {
      rpc?: (definition: unknown) => Record<string, unknown>
    } | null
    if (!client || typeof client.rpc !== "function") return null
    const rpc = client.rpc(NIGHTMARE_RPC)
    const statusGet = rpc["status.get"]
    if (typeof statusGet !== "function") return null
    const forkView = rpc["fork.view"]
    const settingsGet = rpc["settings.get"]
    const settingsSet = rpc["settings.set"]
    const sessionSet = rpc["session.set"]
    const clockClear = rpc["clock.clear"]
    const toolsList = rpc["tools.list"]
    const budgetReset = rpc["budget.reset"]
    const quotaGet = rpc["quota.get"]
    return {
      statusGet: (sessionID: string) =>
        (statusGet as (input: unknown) => Promise<unknown>)({ sessionID }),
      forkView:
        typeof forkView === "function"
          ? (sessionID: string) =>
              (forkView as (input: unknown) => Promise<unknown>)({ sessionID })
          : null,
      settingsGet:
        typeof settingsGet === "function"
          ? (input?: unknown) => (settingsGet as (input?: unknown) => Promise<unknown>)(input ?? {})
          : null,
      settingsSet:
        typeof settingsSet === "function"
          ? (patch: Record<string, unknown>) =>
              (settingsSet as (input: unknown) => Promise<unknown>)(patch)
          : null,
      sessionSet:
        typeof sessionSet === "function"
          ? (sessionID: string, disabled: boolean) =>
              (sessionSet as (input: unknown) => Promise<unknown>)({ sessionID, disabled })
          : null,
      clockClear:
        typeof clockClear === "function"
          ? (sessionID: string) =>
              (clockClear as (input: unknown) => Promise<unknown>)({ sessionID })
          : null,
      toolsGet:
        typeof toolsList === "function"
          ? () => (toolsList as (input: unknown) => Promise<unknown>)({})
          : null,
      budgetReset:
        typeof budgetReset === "function"
          ? (sessionID: string) =>
              (budgetReset as (input: unknown) => Promise<unknown>)({ sessionID })
          : null,
      quotaGet:
        typeof quotaGet === "function"
          ? (input?: { provider?: string; json?: boolean }) =>
              (quotaGet as (input?: unknown) => Promise<unknown>)(input ?? {})
          : null,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- pure helpers

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function clip(text: unknown, max: number): string {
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

function shortSid(sessionID: string): string {
  const s = String(sessionID ?? "")
  return s ? `…${s.slice(-4)}` : "…"
}

/** Short run id for narrow rows (`run_mxk…2rg2`). */
function shortRunID(runID: string): string {
  const s = String(runID ?? "")
  if (s.length <= 10) return s
  return `${s.slice(0, 7)}…${s.slice(-4)}`
}

/** ISO time → `MM-DD HH:MM`; unparseable input is reported as unknown. */
function fmtForkTime(iso: string | null): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const p = (n: number): string => String(n).padStart(2, "0")
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Full tree text for the dialog (indented by relative depth). */
function forkTreeText(view: ForkView): string {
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

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === "string" && err) return err
  return "RPC call failed"
}

function finite(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

function finiteNonNegative(v: unknown): number | null {
  const n = finite(v)
  return n !== null && n >= 0 ? n : null
}

function fmtInt(n: number): string {
  return Number.isFinite(n) ? Math.floor(n).toLocaleString("en-US") : "?"
}

function compactNumber(n: number): string {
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
function fmtUsdPrecise(n: number): string {
  if (!Number.isFinite(n)) return "$?"
  const abs = Math.abs(n)
  if (abs >= 10) return `$${n.toFixed(2)}`
  if (abs >= 0.01) return `$${n.toFixed(4)}`
  if (abs === 0) return "$0"
  return `$${n.toFixed(6)}`
}

function fmtPair(used: number, limit: number, unit: BudgetUnit): string {
  if (unit === "usd") return `${fmtUsd(used)}/${fmtUsd(limit)}`
  return `${compactNumber(used)}/${compactNumber(limit)} tok`
}

function fmtLimit(track: Limit): string {
  return track.unit === "usd" ? fmtUsd(track.limit) : `${compactNumber(track.limit)} tokens`
}

function pct(ratio: number): string {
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
function fmtBudgetValue(track: BudgetTrackView, width: number): string {
  if (!track.known) return `${bar(0, width)} —/${fmtLimitOnly(track)} (no data)`
  const suffix = track.source === "estimate" ? " est" : ""
  return `${bar(ratioOf(track.used, track.limit), width)} ${fmtPair(track.used, track.limit, track.unit)}${suffix}`
}

/** Status-dialog budget line: unknown is "— (no usage data yet)", never 0. */
function budgetLineText(label: string, track: BudgetTrackView): string {
  if (!track.known) {
    return `${label}: — / ${fmtLimitOnly(track)} (no usage data yet — unknown, not 0)`
  }
  const suffix = track.source === "estimate" ? " · est." : " · host"
  return `${label}: ${fmtPair(track.used, track.limit, track.unit)} (${pct(
    ratioOf(track.used, track.limit),
  )})${suffix}${track.exceeded ? " — exceeded" : ""}`
}

/** Status-dialog host token line (bucket breakdown; "—" is unknown, not 0). */
function hostUsageText(host: CumulativeUsageSnapshot | null): string {
  if (!host) return "Host tokens: — (host has not reported; not the same as 0)"
  const t = host.tokens
  return `Host tokens: ${fmtInt(host.total)} total (input ${fmtInt(t.input)}, output ${fmtInt(
    t.output,
  )}, reasoning ${fmtInt(t.reasoning)}, cache read ${fmtInt(t.cache.read)}, cache write ${fmtInt(
    t.cache.write,
  )}) · cost $${host.cost.toFixed(6)}`
}

/** Sidebar usage row: host tokens + cost are primary; never a bare "$0.00". */
function usageRowValue(
  host: CumulativeUsageSnapshot | null,
  snap: StatusSnapshot | null,
  compact: boolean,
): string {
  const compacts = Math.round(snap?.usage.compacts ?? 0)
  if (host) {
    // Delegated subagents are separate sessions: the host snapshot covers the
    // root only, so add the measured subtree (never a guess) to the display.
    const subtree = snap?.subtree.tokens ?? 0
    const total = host.total + subtree
    const cost = fmtUsdPrecise(host.cost + (snap?.subtree.usd ?? 0))
    const subNote = subtree > 0 ? ` (+${compactNumber(subtree)} sub)` : ""
    return compact
      ? `h ${compactNumber(total)}${subtree > 0 ? " +s" : ""} · ${cost} · ${compacts}c`
      : `host ${compactNumber(total)} tok${subNote} · ${cost} · ${compacts}cmp`
  }
  if (snap?.usage.source === "estimate" && snap.usage.known) {
    const cost = fmtUsdPrecise(snap.usage.usd)
    return compact
      ? `est ${compactNumber(snap.usage.tokens)} · h —`
      : `est. ${compactNumber(snap.usage.tokens)} tok · ${cost} · host —`
  }
  return compact ? "host —" : "host — · no usage yet"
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

function clockLabel(clock: StatusSnapshot["clock"]): string {
  if (!clock.exists) return "none"
  const overdue = clock.overdue || clock.remainingMs < 0
  return overdue
    ? `overdue ${fmtDuration(clock.remainingMs)}`
    : `in ${fmtDuration(clock.remainingMs)}`
}

function clockColor(clock: StatusSnapshot["clock"], theme: ThemeView): Color {
  if (!clock.exists) return theme.muted
  return clock.overdue || clock.remainingMs < 0 ? theme.warning : theme.text
}

function mirrorColor(state: string, theme: ThemeView): Color {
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
function themeView(theme: Plugin.Context["theme"]): ThemeView {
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

// ---------------------------------------------------------------- RPC envelope parsing (validated, never invented)

function rpcFailure(raw: Record<string, unknown>): string {
  if (typeof raw.error === "string" && raw.error) return clip(raw.error, 120)
  if (typeof raw.message === "string" && raw.message) return clip(raw.message, 120)
  return "RPC rejected the request"
}

function parseLimit(v: unknown): Limit | null {
  if (!isRecord(v)) return null
  const rawLimit = finite(v.limit)
  if (rawLimit === null) return null
  const limit = Math.floor(rawLimit)
  if (limit <= 0) return null
  const unit = v.unit === "usd" ? "usd" : v.unit === "tokens" ? "tokens" : null
  if (!unit) return null
  return { limit, unit }
}

function parseSettingsSnapshot(raw: unknown): SettingsSnapshot | null {
  if (!isRecord(raw)) return null
  const permissionsMode: PermissionMode | null =
    raw.permissionsMode === "sandbox" || raw.permissionsMode === "full"
      ? raw.permissionsMode
      : null
  if (!permissionsMode) return null
  if (typeof raw.refineAfterAccept !== "boolean") return null
  const mirrorTarget: MirrorTarget | null =
    raw.mirrorTarget === "persona" || raw.mirrorTarget === "prefs" || raw.mirrorTarget === "both"
      ? raw.mirrorTarget
      : null
  if (!mirrorTarget) return null
  // New contract fields: unknown shapes are an unreadable snapshot, not a
  // guessed "inherit"/"none" (an old server is reported, not papered over).
  if (raw.mirrorModel !== null && typeof raw.mirrorModel !== "string") return null
  if (typeof raw.orchestratorPersona !== "string") return null
  if (
    typeof raw.subagentConcurrency !== "number" ||
    !Number.isInteger(raw.subagentConcurrency) ||
    raw.subagentConcurrency < 1 ||
    raw.subagentConcurrency > 5
  ) {
    return null
  }
  if (!Array.isArray(raw.disabledTools) || raw.disabledTools.some((t) => typeof t !== "string")) {
    return null
  }
  if (
    typeof raw.maxFixRounds !== "number" ||
    !Number.isInteger(raw.maxFixRounds) ||
    raw.maxFixRounds < 0 ||
    raw.maxFixRounds > 10
  ) {
    return null
  }
  const mirrorModel: string | null = raw.mirrorModel
  const orchestratorPersona: string = raw.orchestratorPersona
  const subagentConcurrency: number = raw.subagentConcurrency
  const maxFixRounds: number = raw.maxFixRounds
  const disabledTools: string[] = raw.disabledTools as string[]
  if (!isRecord(raw.budget)) return null
  const soft = parseLimit(raw.budget.soft)
  const hard = parseLimit(raw.budget.hard)
  if (!soft || !hard) return null
  if (!isRecord(raw.context)) return null
  const warnAt = finite(raw.context.warnAt)
  const forceAt = finite(raw.context.forceAt)
  const action: ContextAction | null =
    raw.context.action === "ask" || raw.context.action === "compact" ? raw.context.action : null
  if (warnAt === null || forceAt === null || !action) return null
  if (warnAt < 0 || warnAt > 1 || forceAt < 0 || forceAt > 1) return null
  if (forceAt < warnAt) return null
  return {
    permissionsMode,
    refineAfterAccept: raw.refineAfterAccept,
    mirrorTarget,
    mirrorModel,
    orchestratorPersona,
    subagentConcurrency,
    maxFixRounds,
    disabledTools,
    budget: { soft, hard },
    context: { warnAt, forceAt, action },
  }
}

function parseSettingsReply(
  raw: unknown,
): { ok: true; snapshot: SettingsSnapshot } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "RPC returned a non-object settings reply" }
  if (raw.ok === false) return { ok: false, error: rpcFailure(raw) }
  if (raw.ok !== true) return { ok: false, error: "settings.get reply is missing ok:true" }
  const snapshot = parseSettingsSnapshot(raw.snapshot)
  if (!snapshot) return { ok: false, error: "settings.get returned an unreadable snapshot" }
  return { ok: true, snapshot }
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
}

function parseSettingsSetReply(raw: unknown): SettingsSetReply {
  if (!isRecord(raw)) {
    return {
      ok: false,
      applied: [],
      rejected: [],
      toolsMissing: [],
      snapshot: null,
      error: "RPC returned a non-object reply",
    }
  }
  if (raw.ok === false) {
    return { ok: false, applied: [], rejected: [], toolsMissing: [], snapshot: null, error: rpcFailure(raw) }
  }
  if (raw.ok !== true) {
    return {
      ok: false,
      applied: [],
      rejected: [],
      toolsMissing: [],
      snapshot: null,
      error: "settings.set reply is missing ok:true",
    }
  }
  return {
    ok: true,
    applied: stringList(raw.applied),
    rejected: stringList(raw.rejected),
    toolsMissing: stringList(raw.toolsMissing),
    snapshot: parseSettingsSnapshot(raw.snapshot),
    error: "",
  }
}

function parseBudgetTrackState(
  v: unknown,
): { limit: number; unit: BudgetUnit; used: number; exceeded: boolean; source: "host" | "estimate" | "none"; known: boolean } | null {
  if (!isRecord(v)) return null
  const limit = parseLimit(v)
  if (!limit) return null
  const used = finiteNonNegative(v.used)
  if (used === null) return null
  if (typeof v.exceeded !== "boolean") return null
  const source: "host" | "estimate" | "none" =
    v.source === "host" || v.source === "estimate" || v.source === "none" ? v.source : "estimate"
  const known = typeof v.known === "boolean" ? v.known : true
  return { limit: limit.limit, unit: limit.unit, used, exceeded: v.exceeded, source, known }
}

function parseCumulative(raw: unknown): CumulativeUsageSnapshot | null {
  if (!isRecord(raw)) return null
  const cost = finiteNonNegative(raw.cost)
  if (cost === null) return null
  if (!isRecord(raw.tokens)) return null
  const t = raw.tokens
  const cache = isRecord(t.cache) ? t.cache : {}
  const input = finiteNonNegative(t.input)
  const output = finiteNonNegative(t.output)
  const reasoning = finiteNonNegative(t.reasoning)
  const read = finiteNonNegative(cache.read)
  const write = finiteNonNegative(cache.write)
  if (input === null || output === null || reasoning === null || read === null || write === null) {
    return null
  }
  const computed = input + output + reasoning + read + write
  const reported = finiteNonNegative(raw.total)
  return {
    cost,
    tokens: { input, output, reasoning, cache: { read, write } },
    // Host total is authoritative when present; verified sum is the fallback.
    total: reported !== null ? reported : computed,
  }
}

function parseModelUsageLine(v: unknown): ModelUsage | null {
  if (!isRecord(v)) return null
  if (typeof v.providerID !== "string" || !v.providerID) return null
  if (typeof v.modelID !== "string" || !v.modelID) return null
  if (!isRecord(v.tokens)) return null
  const input = finiteNonNegative(v.tokens.input)
  const output = finiteNonNegative(v.tokens.output)
  const reasoning = finiteNonNegative(v.tokens.reasoning)
  if (!isRecord(v.tokens.cache)) return null
  const read = finiteNonNegative(v.tokens.cache.read)
  const write = finiteNonNegative(v.tokens.cache.write)
  if (input === null || output === null || reasoning === null || read === null || write === null) return null
  const total = finiteNonNegative(v.total)
  const usd = finiteNonNegative(v.usd)
  const messages = finiteNonNegative(v.messages)
  if (total === null || usd === null || messages === null) return null
  return {
    providerID: v.providerID,
    modelID: v.modelID,
    tokens: { input, output, reasoning, cache: { read, write } },
    total,
    usd,
    messages,
  }
}

function parseStatusSnapshot(raw: unknown): StatusSnapshot | null {
  if (!isRecord(raw)) return null
  const sessionID = typeof raw.sessionID === "string" ? raw.sessionID : ""
  if (!sessionID) return null

  if (!isRecord(raw.usage)) return null
  const tokens = finiteNonNegative(raw.usage.tokens)
  const usd = finiteNonNegative(raw.usage.usd)
  const compacts = finiteNonNegative(raw.usage.compacts)
  if (tokens === null || usd === null || compacts === null) return null
  const cumulative = parseCumulative(raw.cumulative)
  // Delegated child-session spend (0/0 when the host did not report a tree).
  const subtreeTokens = isRecord(raw.subtree) ? (finiteNonNegative(raw.subtree.tokens) ?? 0) : 0
  const subtreeUsd = isRecord(raw.subtree) ? (finiteNonNegative(raw.subtree.usd) ?? 0) : 0
  const usageSource: "host" | "estimate" | "none" =
    raw.usage.source === "host" || raw.usage.source === "estimate" || raw.usage.source === "none"
      ? raw.usage.source
      : cumulative
        ? "host"
        : "estimate"
  const usageKnown = typeof raw.usage.known === "boolean" ? raw.usage.known : true

  if (!isRecord(raw.budget)) return null
  const soft = parseBudgetTrackState(raw.budget.soft)
  const hard = parseBudgetTrackState(raw.budget.hard)
  if (!soft || !hard) return null

  if (!isRecord(raw.context)) return null
  const warnAt = finite(raw.context.warnAt)
  const forceAt = finite(raw.context.forceAt)
  const action: ContextAction | null =
    raw.context.action === "ask" || raw.context.action === "compact" ? raw.context.action : null
  if (warnAt === null || forceAt === null || !action) return null
  if (warnAt < 0 || warnAt > 1 || forceAt < 0 || forceAt > 1) return null
  if (forceAt < warnAt) return null

  if (!isRecord(raw.clock)) return null
  const clock = raw.clock
  const exists = typeof clock.exists === "boolean" ? clock.exists : null
  const remainingMs = finite(clock.remainingMs)
  const overdue = typeof clock.overdue === "boolean" ? clock.overdue : null
  if (exists === null || remainingMs === null || overdue === null) return null
  const deadlineAt =
    clock.deadlineAt === null || typeof clock.deadlineAt === "number" ? (clock.deadlineAt as number | null) : null
  if (exists && deadlineAt === null) return null
  const human = typeof clock.human === "string" ? clock.human : ""

  if (!isRecord(raw.mirror)) return null
  const mirrorState: StatusSnapshot["mirror"]["state"] | null =
    raw.mirror.state === "idle" ||
    raw.mirror.state === "running" ||
    raw.mirror.state === "ok" ||
    raw.mirror.state === "skipped" ||
    raw.mirror.state === "failed"
      ? raw.mirror.state
      : null
  if (!mirrorState) return null
  const note = typeof raw.mirror.note === "string" ? clip(raw.mirror.note, 220) : ""
  const at = raw.mirror.at === null || typeof raw.mirror.at === "number" ? (raw.mirror.at as number | null) : null

  let todo: StatusSnapshot["todo"] = null
  if (raw.todo === null) {
    todo = null
  } else if (isRecord(raw.todo)) {
    const total = finiteNonNegative(raw.todo.total)
    const done = finiteNonNegative(raw.todo.done)
    const cleared = typeof raw.todo.cleared === "boolean" ? raw.todo.cleared : null
    if (total !== null && done !== null && cleared !== null) {
      todo = { total, done, cleared }
    }
  }

  // Per-session plugin switch. Strict boolean only: a missing/garbled field is
  // reported as enabled (false), never inferred from truthiness.
  const disabled = raw.disabled === true

  // Per-model usage (quota-style). Missing fields default to empty/none/null;
  // malformed rows are dropped, never filled with invented numbers.
  const models = Array.isArray(raw.models)
    ? raw.models.map(parseModelUsageLine).filter((m): m is ModelUsage => m !== null)
    : []
  const modelsSource: StatusSnapshot["modelsSource"] = raw.modelsSource === "host" ? "host" : "none"
  const modelsAt =
    typeof raw.modelsAt === "number" && Number.isFinite(raw.modelsAt) ? raw.modelsAt : null

  return {
    sessionID,
    usage: { tokens, usd, compacts, source: usageSource, known: usageKnown },
    cumulative,
    subtree: { tokens: subtreeTokens, usd: subtreeUsd },
    budget: {
      soft: { limit: soft.limit, unit: soft.unit, used: soft.used, exceeded: soft.exceeded, source: soft.source, known: soft.known },
      hard: { limit: hard.limit, unit: hard.unit, used: hard.used, exceeded: hard.exceeded, source: hard.source, known: hard.known },
    },
    context: { warnAt, forceAt, action },
    clock: { exists, deadlineAt, remainingMs, overdue, human },
    mirror: { state: mirrorState, note, at },
    todo,
    disabled,
    models,
    modelsSource,
    modelsAt,
  }
}

function parseStatusReply(
  raw: unknown,
): { ok: true; snapshot: StatusSnapshot } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "RPC returned a non-object status reply" }
  if (raw.ok === false) return { ok: false, error: rpcFailure(raw) }
  if (raw.ok !== true) return { ok: false, error: "status.get reply is missing ok:true" }
  const snapshot = parseStatusSnapshot(raw.status)
  if (!snapshot) return { ok: false, error: "status.get returned an unreadable snapshot" }
  return { ok: true, snapshot }
}

/** Strict parse of `fork.view` → local view. Malformed nodes are dropped. */
function parseForkView(raw: unknown): ForkView | null {
  if (!isRecord(raw)) return null
  const f = isRecord(raw.fork) ? raw.fork : null
  if (!f) return null
  const treeRaw = Array.isArray(raw.tree) ? raw.tree : []
  const tree: ForkTreeNode[] = []
  for (const node of treeRaw) {
    if (!isRecord(node)) continue
    const id = typeof node.id === "string" ? node.id : ""
    if (!id) continue
    tree.push({
      id,
      short: typeof node.short === "string" && node.short ? node.short : `…${id.slice(-4)}`,
      title: typeof node.title === "string" ? node.title : "",
      parentID: typeof node.parentID === "string" ? node.parentID : null,
      forkSessionID: typeof node.forkSessionID === "string" ? node.forkSessionID : null,
      depth: typeof node.depth === "number" && Number.isFinite(node.depth) ? Math.trunc(node.depth) : 0,
      current: node.current === true,
      subagent: node.subagent === true,
    })
  }
  return {
    sessionID: typeof raw.sessionID === "string" ? raw.sessionID : "",
    isSubagent: raw.isSubagent === true,
    parentID: typeof raw.parentID === "string" ? raw.parentID : null,
    fork: {
      hasFork: f.hasFork === true,
      runID: typeof f.runID === "string" && f.runID ? f.runID : null,
      stage: typeof f.stage === "string" && f.stage ? f.stage : null,
      takenAt: typeof f.takenAt === "string" && f.takenAt ? f.takenAt : null,
      todoTotal: finiteNonNegative(f.todoTotal) ?? 0,
      todoDone: finiteNonNegative(f.todoDone) ?? 0,
      tokens: finiteNonNegative(f.tokens) ?? 0,
      usd: typeof f.usd === "number" && Number.isFinite(f.usd) && f.usd > 0 ? f.usd : 0,
      truncated: f.truncated === true,
    },
    tree,
    truncated: raw.truncated === true,
    note: typeof raw.note === "string" ? raw.note : "",
  }
}

function parseForkReply(
  raw: unknown,
): { ok: true; view: ForkView } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "RPC returned a non-object fork reply" }
  if (raw.ok === false) return { ok: false, error: rpcFailure(raw) }
  if (raw.ok !== true) return { ok: false, error: "fork.view reply is missing ok:true" }
  const view = parseForkView(raw.view)
  if (!view) return { ok: false, error: "fork.view returned an unreadable view" }
  return { ok: true, view }
}

/**
 * Strict parse of `quota.get {json:true}` → sidebar view.
 * Malformed providers/entries are dropped, never zero-filled; a reply that is
 * not an object with a providers array is reported as unreadable (null).
 */
function parseQuotaState(raw: unknown): QuotaStateView | null {
  if (!isRecord(raw)) return null
  const providersRaw = raw.providers
  if (!Array.isArray(providersRaw)) return null
  const providers: QuotaProviderView[] = []
  for (const provider of providersRaw) {
    if (!isRecord(provider)) continue
    if (typeof provider.providerId !== "string" || !provider.providerId) continue
    const entries: QuotaProviderView["entries"] = []
    if (Array.isArray(provider.entries)) {
      for (const candidate of provider.entries) {
        if (!isRecord(candidate)) continue
        const entry: QuotaProviderView["entries"][number] = {}
        if (typeof candidate.value === "string" && candidate.value) entry.value = candidate.value
        if (typeof candidate.percentRemaining === "number" && Number.isFinite(candidate.percentRemaining)) {
          entry.percentRemaining = candidate.percentRemaining
        }
        if (typeof candidate.resultType === "string" && candidate.resultType) {
          entry.resultType = candidate.resultType
        }
        entries.push(entry)
      }
    }
    providers.push({
      providerId: provider.providerId,
      ageMs:
        typeof provider.ageMs === "number" && Number.isFinite(provider.ageMs) ? provider.ageMs : null,
      entries,
    })
  }
  return { exists: raw.exists === true, providers }
}

/** Parse the live provider rows the server probed from `{baseURL}/usage`. */
function parseLiveQuota(raw: unknown): QuotaLiveView[] {
  if (!Array.isArray(raw)) return []
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined
  const out: QuotaLiveView[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.providerId !== "string" || !item.providerId) continue
    const view: QuotaLiveView = { providerId: item.providerId, ok: item.ok === true }
    const remaining = num(item.remaining)
    if (remaining !== undefined) view.remaining = remaining
    const balance = num(item.balance)
    if (balance !== undefined) view.balance = balance
    if (typeof item.unit === "string" && item.unit) view.unit = item.unit
    if (typeof item.plan === "string" && item.plan) view.plan = item.plan
    if (isRecord(item.weekly)) {
      const used = num(item.weekly.used)
      const limit = num(item.weekly.limit)
      if (used !== undefined || limit !== undefined) view.weekly = { used, limit }
    }
    if (isRecord(item.monthly)) {
      const used = num(item.monthly.used)
      const limit = num(item.monthly.limit)
      if (used !== undefined || limit !== undefined) view.monthly = { used, limit }
    }
    if (isRecord(item.today)) {
      const cost = num(item.today.cost)
      if (cost !== undefined) view.today = { cost }
    }
    if (typeof item.error === "string" && item.error) view.error = item.error
    out.push(view)
  }
  return out
}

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
      return `budget soft ${fmtLimit(snapshot.budget.soft)} · hard ${fmtLimit(snapshot.budget.hard)}`
    case "context":
      return `context warn ${pct(snapshot.context.warnAt)} · force ${pct(
        snapshot.context.forceAt,
      )} · ${snapshot.context.action}`
  }
}

// ---------------------------------------------------------------- runtime (cache + loaders + actions)

/**
 * Host usage read for the sidebar. `data.session.get` is the TUI's live
 * SessionInfo store (cost + cumulative token buckets, updated by
 * session.usage.updated); `client.session.get` is the direct host fallback.
 * Returns null when the host has not reported — callers must render "—",
 * never a measured 0.
 */
function hostUsageFromStore(context: Plugin.Context, sessionID: string): CumulativeUsageSnapshot | null {
  try {
    const info = context.data.session.get(sessionID) as unknown
    if (!isRecord(info)) return null
    return parseCumulative({ cost: info.cost, tokens: info.tokens, total: undefined })
  } catch {
    return null
  }
}

async function readHostUsage(context: Plugin.Context, sessionID: string): Promise<CumulativeUsageSnapshot | null> {
  const cached = hostUsageFromStore(context, sessionID)
  if (cached) return cached
  try {
    await context.data.session.sync(sessionID)
  } catch {
    /* sync is best-effort; the direct client read below is the fallback */
  }
  const synced = hostUsageFromStore(context, sessionID)
  if (synced) return synced
  try {
    const info = (await context.client.session.get({ sessionID })) as unknown
    if (!isRecord(info)) return null
    return parseCumulative({ cost: info.cost, tokens: info.tokens, total: undefined })
  } catch {
    return null
  }
}

function freshestHost(
  a: CumulativeUsageSnapshot | null,
  b: CumulativeUsageSnapshot | null,
): CumulativeUsageSnapshot | null {
  if (!a) return b
  if (!b) return a
  // Session totals are cumulative/monotonic for the lifetime of a session:
  // keep the larger snapshot so a slightly stale source cannot roll the row
  // backwards. Ties keep `a` (our own host read).
  if (b.total > a.total) return b
  if (b.total === a.total && b.cost > a.cost) return b
  return a
}

/**
 * A `status.get` that started before a server-confirmed `session.set` can
 * still answer with the pre-switch `disabled` value. Keep the confirmed value
 * for such stale replies; reads started after the confirmation accept the
 * server's value as-is (so another client's change still shows up).
 */
function confirmedSwitchAt(
  confirmed: Map<string, { disabled: boolean; at: number }>,
  sessionID: string,
  startedAt: number,
  snapshot: StatusSnapshot,
): StatusSnapshot {
  const last = confirmed.get(sessionID)
  if (!last || last.at <= startedAt || last.disabled === snapshot.disabled) return snapshot
  return { ...snapshot, disabled: last.disabled }
}

interface Runtime {
  context: Plugin.Context
  cache: TuiCache
  status: (sessionID: string, force: boolean) => Promise<StatusSnapshot | null>
  settings: (force: boolean, sessionID?: string, scope?: SettingsScope) => Promise<SettingsSnapshot | null>
  settingsSnapshot: () => SettingsSnapshot | null
  settingsError: () => string
  statusError: (sessionID: string) => string
  /** Fork snapshot + session tree (read-only). Missing RPC degrades to null. */
  forkView: (sessionID: string, force: boolean) => Promise<ForkView | null>
  forkViewOf: (sessionID: string) => ForkCacheEntry | null
  forkViewError: (sessionID: string) => string
  storeSettings: (snapshot: SettingsSnapshot, sessionID?: string) => void
  /** Patch only the server-confirmed per-session switch (no fake full re-read). */
  storeSessionDisabled: (sessionID: string, disabled: boolean) => void
  rpc: () => RpcApi | null
  /** Quota cache read (global, not per-session). */
  quota: (force?: boolean) => Promise<QuotaStateView | null>
  quotaState: () => QuotaStateView | null
  quotaError: () => string
  selection: () => boolean
  currentSessionID: () => string | undefined
  dispose: () => void
}

function createRuntime(
  context: Plugin.Context,
  cache: TuiCache,
  setCache: (mutation: (draft: TuiCache) => void) => void,
): Runtime {
  const statusInflight = new Map<string, Promise<StatusSnapshot | null>>()
  const settingsInflight = new Map<string, Promise<SettingsSnapshot | null>>()
  // Last server-confirmed per-session plugin switch. A `status.get` that was
  // already in flight when `session.set` confirmed can still answer with the
  // pre-switch value; the confirmed value wins for such stale replies so the
  // sidebar cannot bounce back to "on" (or "off") on its own.
  const confirmedSwitches = new Map<string, { disabled: boolean; at: number }>()
  let disposed = false

  const writeSession = (sessionID: string, value: SessionCache): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        if (!draft.sessions[sessionID] && Object.keys(draft.sessions).length >= MAX_SESSION_CACHE) {
          let oldestID = ""
          let oldestAt = Number.POSITIVE_INFINITY
          for (const [id, entry] of Object.entries(draft.sessions)) {
            if (entry.at < oldestAt) {
              oldestAt = entry.at
              oldestID = id
            }
          }
          if (oldestID) delete draft.sessions[oldestID]
        }
        draft.sessions[sessionID] = value
      })
    } catch {
      /* store disposed / hot reload — keep the UI honest, drop the update */
    }
  }

  const writeSettings = (value: SettingsCache): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        draft.settings = value
      })
    } catch {
      /* store disposed */
    }
  }

  const loadStatus = (sessionID: string, force: boolean): Promise<StatusSnapshot | null> => {
    const sid = String(sessionID ?? "")
    if (!sid) return Promise.resolve(null)
    const existing = statusInflight.get(sid)
    if (existing) return existing
    const current = cache.sessions[sid]
    if (!force && current && current.at > 0 && Date.now() - current.at < STATUS_REFRESH_MIN_MS) {
      return Promise.resolve(current.phase === "ready" ? current.snapshot : null)
    }
    if (!current?.snapshot) {
      writeSession(sid, {
        phase: "loading",
        snapshot: null,
        error: "",
        host: current?.host ?? null,
        at: current?.at ?? 0,
        fetchedAt: current?.fetchedAt ?? 0,
      })
    }
    const run = (async (): Promise<StatusSnapshot | null> => {
      // Anything confirmed after this read started is newer than its answer.
      const startedAt = Date.now()
      // Host usage first: the sidebar must show host tokens for existing
      // history even when the settings/budget RPC is down. Unknown stays null.
      const host = await readHostUsage(context, sid)
      const rpc = rpcOf(context)
      if (!rpc) {
        writeSession(sid, {
          phase: "error",
          snapshot: cache.sessions[sid]?.snapshot ?? null,
          error: "server RPC unavailable (client.rpc missing)",
          host,
          at: Date.now(),
          fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
        })
        return null
      }
      try {
        const reply = parseStatusReply(await rpc.statusGet(sid))
        if (!reply.ok) {
          writeSession(sid, {
            phase: "error",
            snapshot: cache.sessions[sid]?.snapshot ?? null,
            error: reply.error,
            host,
            at: Date.now(),
            fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
          })
          return null
        }
        if (reply.snapshot.sessionID !== sid) {
          writeSession(sid, {
            phase: "error",
            snapshot: cache.sessions[sid]?.snapshot ?? null,
            error: "server returned a snapshot for a different session",
            host,
            at: Date.now(),
            fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
          })
          return null
        }
        const snapshot = confirmedSwitchAt(confirmedSwitches, sid, startedAt, reply.snapshot)
        writeSession(sid, {
          phase: "ready",
          snapshot,
          error: "",
          // Prefer whichever source is further along (both are cumulative);
          // our own host read covers the RPC-unavailable case.
          host: freshestHost(host, reply.snapshot.cumulative),
          at: Date.now(),
          fetchedAt: Date.now(),
        })
        return snapshot
      } catch (err) {
        writeSession(sid, {
          phase: "error",
          snapshot: cache.sessions[sid]?.snapshot ?? null,
          error: errorText(err),
          host,
          at: Date.now(),
          fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
        })
        return null
      }
    })()
    statusInflight.set(sid, run)
    void run.finally(() => {
      if (statusInflight.get(sid) === run) statusInflight.delete(sid)
    })
    return run
  }

  // ---- fork view (read-only; one cache entry per session) -----------------
  const forkInflight = new Map<string, Promise<ForkView | null>>()
  const forkOf = (sessionID: string): ForkCacheEntry | null => {
    const forks = cache.forks ?? {}
    return forks[String(sessionID ?? "")] ?? null
  }
  const writeFork = (sessionID: string, entry: ForkCacheEntry): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        if (!draft.forks) draft.forks = {}
        draft.forks[String(sessionID ?? "")] = entry
      })
    } catch {
      /* store disposed / hot reload */
    }
  }
  const loadFork = (sessionID: string, force: boolean): Promise<ForkView | null> => {
    const sid = String(sessionID ?? "")
    if (!sid) return Promise.resolve(null)
    const existing = forkInflight.get(sid)
    if (existing) return existing
    const current = forkOf(sid)
    if (!force && current && current.at > 0 && Date.now() - current.at < STATUS_REFRESH_MIN_MS) {
      return Promise.resolve(current.view)
    }
    const rpc = rpcOf(context)
    if (!rpc || !rpc.forkView) {
      const error = rpc ? "fork RPC unavailable on this server" : "server RPC unavailable (client.rpc missing)"
      writeFork(sid, { phase: "error", view: current?.view ?? null, error, at: Date.now() })
      return Promise.resolve(current?.view ?? null)
    }
    const forkCall = rpc.forkView
    const run = (async (): Promise<ForkView | null> => {
      try {
        const reply = parseForkReply(await forkCall(sid))
        if (!reply.ok) {
          writeFork(sid, { phase: "error", view: current?.view ?? null, error: reply.error, at: Date.now() })
          return current?.view ?? null
        }
        if (reply.view.sessionID !== sid) {
          writeFork(sid, {
            phase: "error",
            view: current?.view ?? null,
            error: "server returned a fork view for a different session",
            at: Date.now(),
          })
          return current?.view ?? null
        }
        writeFork(sid, { phase: "ready", view: reply.view, error: "", at: Date.now() })
        return reply.view
      } catch (err) {
        writeFork(sid, { phase: "error", view: current?.view ?? null, error: errorText(err), at: Date.now() })
        return current?.view ?? null
      }
    })()
    forkInflight.set(sid, run)
    void run.finally(() => {
      if (forkInflight.get(sid) === run) forkInflight.delete(sid)
    })
    return run
  }

  /** Session id from the router (undefined when no session route is active). */
  const currentSessionID = (): string | undefined => {
    try {
      const route = context.ui.router.current()
      if (route.type === "session") return route.sessionID
    } catch {
      /* router unavailable */
    }
    return undefined
  }

  const loadSettings = (
    force: boolean,
    sessionID?: string,
    scope: SettingsScope = "session",
  ): Promise<SettingsSnapshot | null> => {
    const sid = scope === "global" ? "" : String(sessionID ?? currentSessionID() ?? "default")
    const key = `${scope}:${sid}`
    const inflight = settingsInflight.get(key)
    if (inflight) return inflight
    const current = cache.settings
    if (
      !force &&
      current.phase === "ready" &&
      current.sid === sid &&
      current.scope === scope &&
      current.at > 0 &&
      Date.now() - current.at < SETTINGS_FRESH_MS
    ) {
      return Promise.resolve(current.snapshot)
    }
    // Global scope never overwrites the sidebar cache: the sidebar shows the
    // current session's effective settings, not the persisted defaults.
    if (scope === "session" && (!current.snapshot || current.sid !== sid)) {
      writeSettings({ phase: "loading", snapshot: null, error: "", at: current.at, sid, scope })
    }
    const run = (async (): Promise<SettingsSnapshot | null> => {
      const fail = (error: string): null => {
        if (scope === "session") {
          writeSettings({
            phase: "error",
            snapshot: cache.settings.snapshot,
            error,
            at: Date.now(),
            sid,
            scope,
          })
        }
        return null
      }
      const rpc = rpcOf(context)
      if (!rpc || !rpc.settingsGet) {
        return fail(rpc ? "settings RPC unavailable on this server" : "server RPC unavailable (client.rpc missing)")
      }
      try {
        const input = scope === "global"
          ? { scope: "global" }
          : { scope: "session", sessionID: sid || undefined }
        const reply = parseSettingsReply(await rpc.settingsGet(input))
        if (!reply.ok) return fail(reply.error)
        if (scope === "session") {
          writeSettings({ phase: "ready", snapshot: reply.snapshot, error: "", at: Date.now(), sid, scope })
        }
        return reply.snapshot
      } catch (err) {
        return fail(errorText(err))
      }
    })()
    settingsInflight.set(key, run)
    void run.finally(() => {
      if (settingsInflight.get(key) === run) settingsInflight.delete(key)
    })
    return run
  }

  let quotaInflight: Promise<QuotaStateView | null> | null = null

  const writeQuota = (value: QuotaCache): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        draft.quota = value
      })
    } catch {
      /* store disposed */
    }
  }

  /**
   * Read the provider quota cache through the server RPC (`json:true`).
   * Quota is global (not per-session), so this is fetched on mount and on an
   * explicit refresh only — no timers, no polling.
   */
  const loadQuota = (force = false): Promise<QuotaStateView | null> => {
    if (quotaInflight) return quotaInflight
    // storage.memory survives plugin hot reloads: an older generation's cache
    // has no `quota` field, so never read it unguarded.
    const current: QuotaCache = cache.quota ?? { phase: "idle", state: null, error: "", at: 0 }
    if (!force && current.at > 0 && Date.now() - current.at < QUOTA_REFRESH_MIN_MS) {
      return Promise.resolve(current.state)
    }
    const rpc = rpcOf(context)
    if (!rpc || !rpc.quotaGet) {
      writeQuota({
        phase: "error",
        state: current.state,
        error: "quota RPC unavailable on this server",
        at: Date.now(),
      })
      return Promise.resolve(null)
    }
    const quotaGet = rpc.quotaGet
    const run = (async (): Promise<QuotaStateView | null> => {
      try {
        const raw = await quotaGet({ json: true })
        if (isRecord(raw) && raw.ok === false) {
          writeQuota({
            phase: "error",
            state: cache.quota.state,
            error: rpcFailure(raw),
            at: Date.now(),
          })
          return null
        }
        const state = isRecord(raw) ? parseQuotaState(raw.state) : null
        if (!state) {
          writeQuota({
            phase: "error",
            state: cache.quota.state,
            error: "quota.get returned an unreadable state",
            at: Date.now(),
          })
          return null
        }
        if (isRecord(raw)) state.live = parseLiveQuota(raw.live)
        writeQuota({ phase: "ready", state, error: "", at: Date.now() })
        return state
      } catch (err) {
        writeQuota({
          phase: "error",
          state: cache.quota.state,
          error: errorText(err),
          at: Date.now(),
        })
        return null
      }
    })()
    quotaInflight = run
    void run.finally(() => {
      if (quotaInflight === run) quotaInflight = null
    })
    return run
  }

  return {
    context,
    cache,
    status: loadStatus,
    settings: loadSettings,
    quota: loadQuota,
    quotaState: () => {
      const q = cache.quota
      return q && q.phase === "ready" ? q.state : null
    },
    quotaError: () => cache.quota?.error ?? "",
    settingsSnapshot: () => {
      const s = cache.settings
      return s.phase === "ready" && s.scope === "session" ? s.snapshot : null
    },
    settingsError: () => cache.settings.error,
    statusError: (sessionID: string) => cache.sessions[String(sessionID ?? "")]?.error ?? "",
    forkView: (sessionID: string, force: boolean) => loadFork(sessionID, force),
    forkViewOf: (sessionID: string) => forkOf(sessionID),
    forkViewError: (sessionID: string) => forkOf(sessionID)?.error ?? "",
    storeSettings: (snapshot: SettingsSnapshot, sessionID?: string) => {
      const sid = String(sessionID ?? cache.settings.sid ?? "")
      writeSettings({ phase: "ready", snapshot, error: "", at: Date.now(), sid, scope: "session" })
    },
    storeSessionDisabled: (sessionID: string, disabled: boolean) => {
      const sid = String(sessionID ?? "")
      if (!sid) return
      // Record the confirmed switch first: an older in-flight status.get must
      // not overwrite it with the pre-switch value.
      confirmedSwitches.set(sid, { disabled, at: Date.now() })
      const current = cache.sessions[sid]
      if (!current?.snapshot) return
      // Only the switch was confirmed by the server; keep at/fetchedAt so the
      // row still shows when the rest of the snapshot was actually read.
      writeSession(sid, { ...current, snapshot: { ...current.snapshot, disabled } })
    },
    rpc: () => rpcOf(context),
    selection: () => {
      try {
        const selection = context.renderer.getSelection()
        if (!selection) return false
        const text = selection.getSelectedText()
        return typeof text === "string" && text.length > 0
      } catch {
        return false
      }
    },
    currentSessionID,
    dispose: () => {
      disposed = true
      statusInflight.clear()
      settingsInflight.clear()
      confirmedSwitches.clear()
    },
  }
}

// ---------------------------------------------------------------- user feedback

function toast(runtime: Runtime, message: string, variant: "info" | "success" | "warning" | "error"): void {
  try {
    runtime.context.ui.toast.show({ message: clip(message, 220), variant })
  } catch {
    /* toast unavailable */
  }
}

/** Fire a UI action from a mouse handler without surfacing an unhandled rejection. */
function runAction(promise: Promise<unknown>): void {
  void promise.catch(() => {
    /* dialogs may be unavailable during teardown; the sidebar still shows state */
  })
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
  current: number,
): Promise<number | null> {
  const raw = await runtime.context.ui.dialog.prompt({
    title,
    value: String(current),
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

/**
 * Per-session plugin switch (`session.set`). Server-first like the global
 * settings: the sidebar only flips after the reply confirms the requested
 * value through a strict boolean echo (`disabled` and/or `snapshot.disabled`).
 * A missing/garbled confirmation leaves the shown state untouched and says so.
 */
async function applyPluginSwitch(
  runtime: Runtime,
  sessionID: string,
  disabled: boolean,
): Promise<void> {
  const rpc = runtime.rpc()
  if (!rpc || !rpc.sessionSet) {
    toast(runtime, "not changed — session RPC unavailable; nothing was changed", "error")
    return
  }
  let raw: unknown
  try {
    raw = await rpc.sessionSet(sessionID, disabled)
  } catch (err) {
    toast(runtime, `not confirmed — RPC error: ${clip(errorText(err), 100)} (refreshing server state)`, "error")
    void runtime.status(sessionID, true)
    return
  }
  if (!isRecord(raw) || raw.ok !== true) {
    const err = isRecord(raw) ? rpcFailure(raw) : "session.set returned a non-object reply"
    toast(runtime, `not applied — ${err}`, "error")
    void runtime.status(sessionID, true)
    return
  }
  const confirmed =
    raw.disabled === disabled || (isRecord(raw.snapshot) && raw.snapshot.disabled === disabled)
  if (!confirmed) {
    toast(runtime, "server did not confirm the switch — sidebar left unchanged", "warning")
    void runtime.status(sessionID, true)
    return
  }
  runtime.storeSessionDisabled(sessionID, disabled)
  toast(
    runtime,
    disabled
      ? "plugin off for this session — destructive denylist still enforced"
      : "plugin on for this session",
    disabled ? "warning" : "success",
  )
}

/**
 * `/budget-refresh`: ask the server to clear this session's consumption
 * counter/baseline and the sticky hard-kill marker. Configured soft/hard limits
 * are untouched. `budget.reset` is not gated by the budget hook, so it also
 * works while the session is hard-killed.
 */
async function refreshBudgetUsage(runtime: Runtime): Promise<void> {
  const sid = runtime.currentSessionID()
  if (!sid) {
    toast(runtime, "no active session — open a session first", "info")
    return
  }
  const rpc = runtime.rpc()
  if (!rpc || !rpc.budgetReset) {
    toast(runtime, "not reset — budget RPC unavailable; nothing was changed", "error")
    return
  }
  try {
    const raw = await rpc.budgetReset(sid)
    if (!isRecord(raw) || raw.ok !== true) {
      const err = isRecord(raw) ? rpcFailure(raw) : "budget.reset returned a non-object reply"
      toast(runtime, `not reset — ${err}`, "error")
      return
    }
    toast(runtime, "预算消耗已清空（soft/hard 设定值不变）", "success")
    void runtime.status(sid, true)
    void runtime.settings(true, sid)
  } catch (err) {
    toast(runtime, `not reset — ${clip(errorText(err), 100)}`, "error")
  }
}

async function openQuotaDialog(runtime: Runtime): Promise<void> {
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

async function editSetting(
  runtime: Runtime,
  key: SettingKey,
  sessionID: string | undefined,
  scope: SettingsScope = "session",
): Promise<void> {
  const cfg = await runtime.settings(true, sessionID, scope)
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
      currentTrack.limit,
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
            `The last status snapshot shows ${fmtPair(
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

function aboutMessage(): string {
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

// Independent of the native active-only picker, tool metadata and Nightmare RPC.
async function openSubagents(runtime: Runtime, sid = runtime.currentSessionID()): Promise<void> {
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

async function openSettingsDialog(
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
  for (;;) {
    const area = await dialog.select<string>({
      title:
        scope === "global"
          ? "Nightmare · GLOBAL defaults (persisted; new sessions inherit)"
          : "Nightmare · session settings (this conversation only; new sessions keep global)",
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
          title: `Budget hard · ${fmtLimit(current.budget.hard)}`,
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
    if (area === undefined) return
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

// ---------------------------------------------------------------- dialogs: status / refresh / clock

async function refreshCurrent(runtime: Runtime, sessionID: string | undefined): Promise<boolean> {
  const sid = sessionID ?? runtime.currentSessionID()
  const statusPromise = sid ? runtime.status(sid, true) : Promise.resolve(null)
  const [status, settings, quota] = await Promise.all([
    statusPromise,
    runtime.settings(true, sid),
    runtime.quota(true),
    sid ? runtime.forkView(sid, true) : Promise.resolve(null),
  ])
  const ok = (!sid || status !== null) && settings !== null
  if (ok) {
    toast(
      runtime,
      quota !== null
        ? sid
          ? "server snapshot + quota refreshed"
          : "server settings + quota refreshed"
        : sid
          ? "server snapshot refreshed (quota unavailable)"
          : "server settings refreshed (quota unavailable)",
      quota !== null ? "success" : "warning",
    )
  } else {
    const bits: string[] = []
    if (sid && !status) bits.push(`status: ${clip(runtime.statusError(sid) || "unavailable", 70)}`)
    if (!settings) bits.push(`settings: ${clip(runtime.settingsError() || "unavailable", 70)}`)
    toast(runtime, `refresh incomplete — ${bits.join(" · ")}`, "warning")
  }
  return ok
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
    lines.push(budgetLineText("Budget hard (blocking)", s.budget.hard))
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
  const cfg = runtime.settingsSnapshot()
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
      )}, hard ${fmtLimit(cfg.budget.hard)}; context ${pct(cfg.context.warnAt)}/${pct(
        cfg.context.forceAt,
      )} ${cfg.context.action}`,
    )
  } else {
    lines.push(`Settings (live server): unavailable${runtime.settingsError() ? ` — ${clip(runtime.settingsError(), 120)}` : ""}`)
  }
  if (cache?.fetchedAt) {
    const d = new Date(cache.fetchedAt)
    lines.push(`As of ${d.toLocaleTimeString("en-US", { hour12: false })} (RPC read only on mount/refresh/events)`)
  }
  lines.push("Read-only report. Edit via /nightmare-settings; sidebar rows are clickable.")
  return lines.join("\n")
}

async function openStatusDialog(runtime: Runtime): Promise<void> {
  const sid = runtime.currentSessionID()
  if (!sid) {
    toast(runtime, "no active session — open a session to read Nightmare status", "info")
    return
  }
  const [fetched] = await Promise.all([runtime.status(sid, true), runtime.settings(true, sid)])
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

async function clearClock(runtime: Runtime, sessionID: string): Promise<void> {
  const rpc = runtime.rpc()
  if (!rpc || !rpc.clockClear) {
    toast(runtime, "not cleared — clock RPC unavailable", "error")
    return
  }
  const confirmed = await runtime.context.ui.dialog.confirm({
    title: "Clear session deadline?",
    message:
      "This clears the server-side clock for this session. It does not stop or kill the task; the clock is a reporting gate only.",
    label: { confirm: "clear deadline", cancel: "keep" },
  })
  if (confirmed !== true) return
  try {
    const raw = await rpc.clockClear(sessionID)
    if (!isRecord(raw) || raw.ok !== true) {
      const err = isRecord(raw) ? rpcFailure(raw) : "clock.clear returned a non-object"
      toast(runtime, `not cleared — ${err}`, "error")
      return
    }
    const result = isRecord(raw.result) ? raw.result : {}
    const cleared = result.cleared === true
    toast(runtime, cleared ? "server cleared the session deadline" : "server reports no deadline was set", "info")
    void runtime.status(sessionID, true)
  } catch (err) {
    toast(runtime, `not cleared — ${clip(errorText(err), 100)}`, "error")
  }
}

// ---------------------------------------------------------------- sidebar render

function Row(props: {
  runtime: Runtime
  theme: ThemeView
  label: string
  labelWidth: number
  /** Layout ellipsis for labels that are data (model ids), never for fixed UI words. */
  labelTruncate?: boolean
  value: string
  valueColor?: Color
  labelColor?: Color
  action?: string
  onActivate?: () => void
}): JSX.Element {
  const [hover, setHover] = createSignal(false)
  const interactive = (): boolean => typeof props.onActivate === "function"
  const activate = (event: { button?: number }): void => {
    if (event.button !== undefined && event.button !== 0) return
    if (props.runtime.selection()) return
    props.onActivate?.()
  }
  return (
    <box
      width="100%"
      flexDirection="row"
      justifyContent="space-between"
      paddingLeft={1}
      backgroundColor={interactive() && hover() ? props.theme.hover : undefined}
      onMouseOver={() => {
        if (interactive()) setHover(true)
      }}
      onMouseOut={() => setHover(false)}
      onMouseUp={interactive() ? (event) => activate(event) : undefined}
    >
      <text
        width={props.labelWidth}
        flexShrink={0}
        wrapMode="none"
        truncate={props.labelTruncate === true}
        fg={interactive() && hover() ? props.theme.text : props.labelColor ?? props.theme.muted}
      >
        {props.label}
      </text>
      <box flexDirection="row" justifyContent="flex-end" flexShrink={1} minWidth={0}>
        <text
          wrapMode="none"
          truncate={true}
          flexShrink={1}
          textAlign="right"
          fg={props.valueColor ?? props.theme.text}
        >
          {props.value}
        </text>
        {props.action ? (
          <text
            wrapMode="none"
            flexShrink={0}
            fg={interactive() && hover() ? props.theme.text : props.theme.muted}
          >
            {` ${hover() ? "›" : "·"} ${props.action}`}
          </text>
        ) : null}
      </box>
    </box>
  )
}

function SectionHeader(props: {
  theme: ThemeView
  label: string
  compact: boolean
  hint?: string
}): JSX.Element {
  return (
    <box
      width="100%"
      flexDirection="row"
      alignItems="center"
      border={["bottom"]}
      borderColor={props.theme.hover}
      marginTop={props.compact ? 0 : 1}
      paddingLeft={1}
    >
      <text wrapMode="none" truncate={true} fg={props.theme.text}>
        {props.label}
      </text>
      {props.hint ? (
        <text flexGrow={1} wrapMode="none" truncate={true} textAlign="right" fg={props.theme.muted}>
          {props.hint}
        </text>
      ) : null}
    </box>
  )
}

function Sidebar(props: { runtime: Runtime; sessionID: string }): JSX.Element {
  const context = props.runtime.context
  const [width, setWidth] = createSignal(0)
  let root: BoxRenderable | undefined

  // Mount / session-change fetch. Settings are session-effective; load on
  // mount and refetch whenever the routed session changes.
  // onMount (not an idle check) also refreshes after a plugin hot reload,
  // because storage.memory survives generations with its old snapshot.
  onMount(() => {
    void props.runtime.settings(true)
    // Quota is global (not per-session); one read on mount, refreshed by the
    // explicit `refresh` row or by clicking a quota row.
    void props.runtime.quota(false)
  })
  createEffect(() => {
    const sid = props.sessionID
    if (sid) {
      void props.runtime.status(sid, true)
      // Settings are session-effective now: switching sessions must refetch,
      // otherwise the sidebar would show another session's overrides.
      void props.runtime.settings(true, sid)
      // Fork snapshot + session tree for this session (read-only).
      void props.runtime.forkView(sid, true)
    }
  })

  const compact = (): boolean => {
    const w = width()
    // Normal rows are laid out for 35 columns (host sidebar content is ~35-37).
    // Below that, switch to short labels/values instead of truncating numbers.
    return w > 0 && w < 35
  }

  const session = () => props.runtime.cache.sessions[props.sessionID]
  const snapshot = (): StatusSnapshot | null => session()?.snapshot ?? null
  /** Host cumulative usage: our live read first, then the server snapshot. */
  const hostUsage = (): CumulativeUsageSnapshot | null => session()?.host ?? snapshot()?.cumulative ?? null
  const runtime = props.runtime

  const runState = (): string => {
    try {
      return context.data.session.status(props.sessionID)
    } catch {
      return "?"
    }
  }

  const connection = (th: ThemeView): { label: string; color: Color } => {
    const s = session()
    if (!s || s.phase === "idle" || s.phase === "loading") {
      return { label: "sync", color: th.muted }
    }
    if (s.phase === "ready") return { label: "live", color: th.success }
    return s.snapshot
      ? { label: "stale", color: th.warning }
      : { label: "offline", color: th.error }
  }

  const settings = (): SettingsSnapshot | null => props.runtime.settingsSnapshot()

  const settingsRow = (): JSX.Element => {
    const th = themeView(context.theme)
    const cfg = settings()
    if (cfg) {
      const value = compact()
        ? `${cfg.permissionsMode === "sandbox" ? "sandbox" : "full"} · ${cfg.refineAfterAccept ? "refine" : "off"}`
        : `${cfg.permissionsMode} · refine ${cfg.refineAfterAccept ? "on" : "off"}`
      return (
        <Row
          runtime={runtime}
          theme={th}
          label={compact() ? "cfg" : "settings"}
          labelWidth={compact() ? 5 : 9}
          value={value}
          action="edit"
          onActivate={() => {
            runAction(openSettingsDialog(runtime, props.sessionID))
          }}
        />
      )
    }
    return (
      <Row
        runtime={runtime}
        theme={th}
        label={compact() ? "cfg" : "settings"}
        labelWidth={compact() ? 5 : 9}
        value="unavailable (RPC)"
        valueColor={th.warning}
        action="retry"
        onActivate={() => {
          runAction(openSettingsDialog(runtime, props.sessionID))
        }}
      />
    )
  }

  const pluginRow = (): JSX.Element => {
    const th = themeView(context.theme)
    const snap = session()?.snapshot ?? null
    const off = snap?.disabled === true
    if (!snap) {
      // No snapshot = switch state unknown; never render a guessed "on".
      return (
        <Row
          runtime={runtime}
          theme={th}
          label={compact() ? "plg" : "plugin"}
          labelWidth={compact() ? 5 : 9}
          value="?"
          valueColor={th.muted}
        />
      )
    }
    return (
      <Row
        runtime={runtime}
        theme={th}
        label={compact() ? "plg" : "plugin"}
        labelWidth={compact() ? 5 : 9}
        value={off ? "off" : "on"}
        valueColor={off ? th.warning : th.text}
        action={compact() ? "toggle" : off ? "turn on" : "turn off"}
        onActivate={() => {
          // Read the cache at click time so a concurrent refresh cannot make
          // the closure toggle from a stale value.
          const current = session()?.snapshot?.disabled === true
          runAction(applyPluginSwitch(runtime, props.sessionID, !current))
        }}
      />
    )
  }

  const content = (): JSX.Element[] => {
    const rows: JSX.Element[] = []
    const c = compact()
    const th = themeView(context.theme)
    const s = session()
    const snap = snapshot()
    const conn = connection(th)
    const forkEntry = runtime.forkViewOf(props.sessionID)
    const fv = forkEntry?.view ?? null

    rows.push(
      <Row
        runtime={runtime}
        theme={th}
        label={c ? "NM" : "NIGHTMARE"}
        labelWidth={c ? 3 : 10}
        value={
          c
            ? `${conn.label} · ${shortSid(props.sessionID)}`
            : `${conn.label} · ${shortSid(props.sessionID)} · ${runState()}`
        }
        valueColor={conn.color}
        action={c ? "open" : "settings"}
        onActivate={() => {
          runAction(openSettingsDialog(runtime, props.sessionID))
        }}
      />,
      <Row
        runtime={runtime}
        theme={th}
        label="subagents"
        labelWidth={10}
        value="all states"
        action="open"
        onActivate={() => runAction(openSubagents(runtime, props.sessionID))}
      />,
    )

    if (s?.phase === "error" && s.error) {
      rows.push(
        <text width="100%" wrapMode="none" truncate={true} fg={th.error}>
          {`rpc ${clip(s.error, c ? 20 : 31)}`}
        </text>,
      )
    }

    rows.push(
      <SectionHeader
        theme={th}
        compact={c}
        label={c ? "STATUS" : "STATUS / CONNECTION"}
        hint={conn.label}
      />,
    )

    if (!snap) {
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "srv" : "server"}
          labelWidth={c ? 5 : 9}
          value={
            s?.phase === "error"
              ? c
                ? "unavailable"
                : "unavailable — no live values"
              : c
                ? "waiting for RPC…"
                : "waiting for RPC snapshot…"
          }
          valueColor={s?.phase === "error" ? th.error : th.muted}
          action={s?.phase === "error" ? "retry" : undefined}
          onActivate={
            s?.phase === "error"
              ? () => {
                  runAction(refreshCurrent(runtime, props.sessionID))
                }
              : undefined
          }
        />,
      )
      // Host usage is independent of the settings/budget RPC: show it as soon
      // as the host reports, even while status.get is down or still loading.
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "use" : "usage"}
          labelWidth={c ? 5 : 9}
          value={usageRowValue(hostUsage(), snapshot(), c)}
          valueColor={hostUsage() ? th.text : th.muted}
        />,
      )
    } else {
      const soft = snap.budget.soft
      const hard = snap.budget.hard
      rows.push(
        <SectionHeader
          theme={th}
          compact={c}
          label={c ? "LIMITS" : "BUDGET & CONTEXT"}
          hint={c ? "edit" : "click to edit"}
        />,
      )
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "soft" : "budget soft"}
          labelWidth={c ? 5 : 12}
          value={fmtBudgetValue(soft, c ? 4 : 8)}
          valueColor={!soft.known ? th.muted : soft.exceeded ? th.warning : th.text}
          action="edit"
          onActivate={() => {
            runAction(editSetting(runtime, "budgetSoft", props.sessionID))
          }}
        />,
      )
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "hard" : "budget hard"}
          labelWidth={c ? 5 : 12}
          value={fmtBudgetValue(hard, c ? 4 : 8)}
          valueColor={!hard.known ? th.muted : hard.exceeded ? th.error : th.text}
          action="edit"
          onActivate={() => {
            runAction(editSetting(runtime, "budgetHard", props.sessionID))
          }}
        />,
      )
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "ctx" : "context"}
          labelWidth={c ? 5 : 9}
          value={
            c
              ? `${pct(snap.context.warnAt)}/${pct(snap.context.forceAt)} ${snap.context.action}`
              : `warn ${pct(snap.context.warnAt)} · force ${pct(snap.context.forceAt)} · ${snap.context.action}`
          }
          action="edit"
          onActivate={() => {
            runAction(editSetting(runtime, "context", props.sessionID))
          }}
        />,
      )
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "use" : "usage"}
          labelWidth={c ? 5 : 9}
          value={usageRowValue(hostUsage(), snap, c)}
          valueColor={hostUsage() ? th.text : th.muted}
        />,
      )
      // Provider quota/balance from the read-only quota cache (global, not
      // per-session). Missing/empty cache is stated honestly; never zero-filled.
      // Click a provider row to open the full text report dialog.
      rows.push(
        <SectionHeader
          theme={th}
          compact={c}
          label={c ? "QUOTA" : "QUOTA / BALANCE"}
          hint={
            runtime.quotaState()
              ? (runtime.quotaState()?.live?.length ?? 0) > 0
                ? "live"
                : "cache"
              : runtime.quotaError()
                ? "unavailable"
                : "…"
          }
        />,
      )
      {
        const quota = runtime.quotaState()
        if (quota) {
          // Live provider /usage rows win; the opencode-quota cache is the
          // fallback when no provider answered (e.g. non-DaseinAI gateways).
          const live = quota.live ?? []
          const quotaRows =
            live.length > 0 ? liveQuotaRows(live, { max: c ? 2 : 3 }) : quotaSidebarRows(quota, { max: c ? 2 : 3 })
          for (const row of quotaRows) {
            rows.push(
              <Row
                runtime={runtime}
                theme={th}
                label={row.label}
                labelWidth={c ? 9 : 13}
                labelTruncate={true}
                value={row.value}
                valueColor={
                  row.tone === "warning" ? th.warning : row.tone === "muted" ? th.muted : th.text
                }
                onActivate={() => {
                  runAction(openQuotaDialog(runtime))
                }}
              />,
            )
          }
        } else {
          rows.push(
            <Row
              runtime={runtime}
              theme={th}
              label={c ? "quo" : "quota"}
              labelWidth={c ? 5 : 9}
              value={runtime.quotaError() ? "unavailable (RPC)" : "loading…"}
              valueColor={runtime.quotaError() ? th.warning : th.muted}
              action={runtime.quotaError() ? "retry" : undefined}
              onActivate={() => {
                runAction(runtime.quota(true))
              }}
            />,
          )
        }
      }
      // Per-model usage (quota-style). Server order is total-desc; never re-sort.
      // Missing data is "no model data", never a fabricated 0.
      rows.push(
        <SectionHeader
          theme={th}
          compact={c}
          label="MODELS"
          hint={
            snap.modelsSource === "host"
              ? snap.modelsAt !== null
                ? new Date(snap.modelsAt).toLocaleTimeString("en-US", { hour12: false })
                : "host"
              : "none"
          }
        />,
      )
      if (snap.models.length === 0) {
        rows.push(
          <Row
            runtime={runtime}
            theme={th}
            label={c ? "mdl" : "models"}
            labelWidth={c ? 5 : 9}
            value="no model data"
            valueColor={th.muted}
          />,
        )
      } else {
        for (const m of snap.models.slice(0, MODELS_SHOWN)) {
          rows.push(
            <Row
              runtime={runtime}
              theme={th}
              label={m.modelID}
              labelWidth={c ? 9 : 13}
              labelTruncate={true}
              value={`${compactNumber(m.total)} tok · ${fmtUsdPrecise(m.usd)}`}
              valueColor={th.text}
            />,
          )
        }
        const hidden = snap.models.length - MODELS_SHOWN
        if (hidden > 0) {
          // Not clickable on purpose: the rest is informational only.
          rows.push(
            <text width="100%" wrapMode="none" truncate={true} fg={th.muted}>
              {`+${hidden} more`}
            </text>,
          )
        }
      }
      rows.push(
        <SectionHeader theme={th} compact={c} label={c ? "SESSION" : "SESSION SIGNALS"} hint="live" />,
      )
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "clk" : "clock"}
          labelWidth={c ? 5 : 9}
          value={clockLabel(snap.clock)}
          valueColor={clockColor(snap.clock, th)}
          action={snap.clock.exists ? "clear" : undefined}
          onActivate={
            snap.clock.exists
              ? () => {
                  runAction(clearClock(runtime, props.sessionID))
                }
              : undefined
          }
        />,
      )
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "todo" : "todo"}
          labelWidth={c ? 5 : 9}
          value={snap.todo ? `${fmtInt(snap.todo.done)}/${fmtInt(snap.todo.total)} done` : "unavailable"}
          valueColor={
            snap.todo && snap.todo.cleared
              ? th.muted
              : snap.todo && snap.todo.total > 0 && snap.todo.done >= snap.todo.total
                ? th.success
                : th.text
          }
        />,
      )
      // Fork / session structure: one visible place for the fork snapshot and
      // where this session sits in the host tree (parent / subagent / native fork).
      rows.push(
        <SectionHeader
          theme={th}
          compact={c}
          label={c ? "FORK" : "FORK / SESSION TREE"}
          hint={fv ? (fv.isSubagent ? "subagent" : fv.fork.hasFork ? "snapshot" : "off") : forkEntry ? "stale" : "sync"}
        />,
      )
      if (!forkEntry) {
        rows.push(
          <text width="100%" wrapMode="none" truncate={true} fg={th.muted}>
            {c ? "fork: loading…" : "fork: waiting for fork.view…"}
          </text>,
        )
      } else if (!fv) {
        rows.push(
          <text width="100%" wrapMode="none" truncate={true} fg={th.error}>
            {`fork ${clip(forkEntry.error || "unavailable", c ? 22 : 33)}`}
          </text>,
        )
      } else {
        const f = fv.fork
        const viewTree = (): void => {
          runAction(
            context.ui.dialog.alert({
              title: "Nightmare · fork / session structure",
              message: forkTreeText(fv),
            }),
          )
        }
        rows.push(
          <Row
            runtime={runtime}
            theme={th}
            label={c ? "fork" : "fork"}
            labelWidth={c ? 5 : 9}
            value={
              f.hasFork
                ? c
                  ? `${fmtForkTime(f.takenAt) || "?"} · ${fmtInt(f.todoDone)}/${fmtInt(f.todoTotal)}`
                  : `${fmtForkTime(f.takenAt) || "time ?"} · todo ${fmtInt(f.todoDone)}/${fmtInt(f.todoTotal)} · ${compactNumber(f.tokens)} tok`
                : fv.isSubagent
                  ? "subagent · off"
                  : "not forked"
            }
            valueColor={f.hasFork ? th.success : th.muted}
            action="view"
            onActivate={viewTree}
          />,
        )
        rows.push(
          <Row
            runtime={runtime}
            theme={th}
            label={c ? "run" : "run"}
            labelWidth={c ? 5 : 9}
            value={f.runID ? `${f.stage ?? "?"} · ${shortRunID(f.runID)}` : "—"}
            valueColor={f.runID ? th.text : th.muted}
          />,
        )
        rows.push(
          <Row
            runtime={runtime}
            theme={th}
            label={c ? "tree" : "tree"}
            labelWidth={c ? 5 : 9}
            value={`${fmtInt(fv.tree.length)} node${fv.tree.length === 1 ? "" : "s"}${fv.truncated ? " · capped" : ""}`}
            valueColor={th.text}
            action="view"
            onActivate={viewTree}
          />,
        )
        if (forkEntry.error) {
          rows.push(
            <text width="100%" wrapMode="none" truncate={true} fg={th.warning}>
              {`fork stale: ${clip(forkEntry.error, c ? 20 : 31)}`}
            </text>,
          )
        }
      }
      const cfg = settings()
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "mir" : "mirror"}
          labelWidth={c ? 5 : 9}
          value={`${snap.mirror.state}${cfg ? ` · target ${cfg.mirrorTarget}` : ""}`}
          valueColor={mirrorColor(snap.mirror.state, th)}
          action={cfg ? "edit" : undefined}
          onActivate={
            cfg
              ? () => {
                  runAction(editSetting(runtime, "mirrorTarget", props.sessionID))
                }
              : undefined
          }
        />,
      )
      // Assesser rework ceiling: user-decided number of fix rounds before the
      // assess stops and reports honestly (0 = never rework).
      rows.push(
        <Row
          runtime={runtime}
          theme={th}
          label={c ? "fix" : "rework"}
          labelWidth={c ? 5 : 9}
          value={cfg ? `${cfg.maxFixRounds} round${cfg.maxFixRounds === 1 ? "" : "s"}` : "unavailable"}
          valueColor={cfg ? th.text : th.muted}
          action={cfg ? "edit" : undefined}
          onActivate={
            cfg
              ? () => {
                  runAction(editSetting(runtime, "maxFixRounds", props.sessionID))
                }
              : undefined
          }
        />,
      )
      if (snap.disabled) {
        // One-glance warning: the switch only soft-disables nightmare gates;
        // the destructive-command denylist is never disabled.
        rows.push(
          <text width="100%" wrapMode="none" truncate={true} fg={th.warning}>
            {c ? "plugin off · denylist on" : "plugin off · denylist still enforced"}
          </text>,
        )
      }
    }

    rows.push(<SectionHeader theme={th} compact={c} label={c ? "CTRL" : "CONTROLS"} hint="sidebar" />)
    rows.push(settingsRow())
    rows.push(pluginRow())

    rows.push(
      <Row
        runtime={runtime}
        theme={th}
        label={c ? "rfr" : "refresh"}
        labelWidth={c ? 5 : 9}
        value={c ? "RPC" : "from server RPC"}
        valueColor={th.muted}
        action="sync"
        onActivate={() => {
          runAction(refreshCurrent(runtime, props.sessionID))
        }}
      />,
    )

    rows.push(
      <text width="100%" wrapMode="none" truncate={true} fg={th.muted}>
        {c ? "/nightmare-settings" : "click rows · /nightmare-settings"}
      </text>,
    )
    return rows
  }

  return (
    <box
      ref={(node) => {
        root = node
        setWidth(node.width)
      }}
      onSizeChange={() => {
        if (root) setWidth(root.width)
      }}
      width="100%"
      flexDirection="column"
      paddingBottom={1}
    >
      {content()}
    </box>
  )
}

// ---------------------------------------------------------------- plugin entry

export default Plugin.define({
  id: "opencode-nightmare-tui",
  setup(context) {
    const [cache, setCache] = context.storage.memory<TuiCache>("nightmare-tui-cache", {
      initial: emptyCache(),
    })
    const runtime = createRuntime(context, cache, setCache)

    const unslot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <Sidebar runtime={runtime} sessionID={input.sessionID} />,
    })

    // Typed, event-driven refresh only — no timers, no polling. Usage events
    // are rate-limited inside runtime.status; terminal events force a read.
    const unsubscribers = [
      context.data.on("session.usage.updated", (event) => {
        void runtime.status(event.data.sessionID, false)
      }),
      context.data.on("session.status", (event) => {
        void runtime.status(event.data.sessionID, true)
      }),
      context.data.on("session.idle", (event) => {
        void runtime.status(event.data.sessionID, true)
      }),
      context.data.on("session.execution.succeeded", (event) => {
        void runtime.status(event.data.sessionID, true)
        void runtime.forkView(event.data.sessionID, true)
      }),
      context.data.on("session.execution.failed", (event) => {
        void runtime.status(event.data.sessionID, true)
        void runtime.forkView(event.data.sessionID, true)
      }),
      // Answering the fork form creates (or refuses) the snapshot: refresh the
      // read-only Fork section immediately instead of waiting for a turn.
      context.data.on("form.replied", (event) => {
        const sid = event.data.sessionID
        if (sid) void runtime.forkView(sid, true)
      }),
      context.data.on("session.compaction.ended", (event) => {
        void runtime.status(event.data.sessionID, true)
      }),
      context.data.on("server.connected", () => {
        void runtime.settings(true)
        const sid = runtime.currentSessionID()
        if (sid) void runtime.status(sid, true)
      }),
    ]

    // Child sessions open in composer mode, where the normal sidebar is hidden.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "nightmare.subagents",
        title: "Nightmare: open subagents",
        description: "Browse direct child sessions, including completed, failed and interrupted tasks.",
        group: "nightmare",
        palette: true,
        slash: { name: "nightmare-subagents" },
        run: () => openSubagents(runtime),
      }],
    }))

    context.keymap.layer(() => ({
      commands: [
        {
          id: "nightmare.settings",
          title: "Nightmare: session settings (this conversation only)",
          description:
            "Edit effective settings for the CURRENT session only. Session edits are in-memory and never change the persisted global defaults or new sessions.",
          group: "nightmare",
          palette: true,
          slash: { name: "nightmare-settings" },
          run: async () => {
            try {
              await openSettingsDialog(runtime, undefined, "session")
            } catch {
              /* host dialog unavailable — sidebar still shows RPC state */
            }
          },
        },
        {
          id: "nightmare.settings.global",
          title: "Nightmare: GLOBAL settings (persisted defaults for new sessions)",
          description:
            "Edit the persisted global defaults. New sessions inherit them; the current session follows them unless it has its own session override.",
          group: "nightmare",
          palette: true,
          run: async () => {
            try {
              await openSettingsDialog(runtime, undefined, "global")
            } catch {
              /* host dialog unavailable */
            }
          },
        },
        {
          id: "nightmare.quota",
          title: "Nightmare: quota / balance (read-only cache)",
          description:
            "Show provider balance/quota from the @slkiser/opencode-quota on-disk cache. No network, no writes; true cache age is shown.",
          group: "nightmare",
          palette: true,
          run: async () => {
            await openQuotaDialog(runtime)
          },
        },
        {
          id: "nightmare.status",
          title: "Nightmare: status report (read-only)",
          description:
            "Read the current session's server snapshot and show it as text. Useful when the sidebar is hidden on a narrow terminal.",
          group: "nightmare",
          palette: true,
          slash: { name: "nightmare-status" },
          run: async () => {
            await openStatusDialog(runtime)
          },
        },
        {
          id: "nightmare.about",
          title: "Nightmare: about / security & config",
          description:
            "Explain what is server-applied or advisory, restart semantics, Mirror ownership, and privacy. Available even when RPC is down.",
          group: "nightmare",
          palette: true,
          slash: { name: "nightmare-about" },
          run: async () => {
            try {
              await context.ui.dialog.alert({
                title: "Nightmare · configuration and security",
                message: aboutMessage(),
              })
            } catch {
              /* dialog unavailable */
            }
          },
        },
        {
          id: "nightmare.refresh",
          title: "Nightmare: refresh server status",
          description:
            "Re-read status + settings for the current session via RPC. Unavailable RPC is reported, never faked.",
          group: "nightmare",
          palette: true,
          run: async () => {
            await refreshCurrent(runtime, runtime.currentSessionID())
          },
        },
        {
          id: "nightmare.budget.refresh",
          title: "Nightmare: refresh budget usage (/budget-refresh)",
          description:
            "Clear this session's budget consumption counter/baseline and the sticky hard-kill marker via RPC. Configured soft/hard limits are unchanged; works even when the session is hard-killed.",
          group: "nightmare",
          palette: true,
          // No slash: the server command provides the "/" entry; this palette
          // action runs the same handler.
          run: async () => {
            await refreshBudgetUsage(runtime)
          },
        },
        {
          id: "nightmare.plugin.off",
          title: "Nightmare: turn plugin off for this session",
          description:
            "Call session.set { disabled: true } via RPC for this session only. Budget/context gates and Mirror are skipped; the destructive-command denylist stays enforced. Server-first: the sidebar flips only after the reply confirms.",
          group: "nightmare",
          palette: true,
          slash: { name: "nightmare-off" },
          run: async () => {
            const sid = runtime.currentSessionID()
            if (!sid) {
              toast(runtime, "no active session — open a session first", "info")
              return
            }
            await applyPluginSwitch(runtime, sid, true)
          },
        },
        {
          id: "nightmare.plugin.stop",
          title: "Nightmare: stop for this session (/nightmare_stop)",
          description:
            "Stop all nightmare behaviour for the current session: budget/context gates, Mirror, auto-run, and other nightmare_* tools. The destructive-command denylist stays enforced. Re-enable with /nightmare-on.",
          group: "nightmare",
          palette: true,
          run: async () => {
            const sid = runtime.currentSessionID()
            if (!sid) {
              toast(runtime, "no active session — open a session first", "info")
              return
            }
            await applyPluginSwitch(runtime, sid, true)
          },
        },
        {
          id: "nightmare.plugin.on",
          title: "Nightmare: turn plugin on for this session",
          description:
            "Call session.set { disabled: false } via RPC for this session only. Server-first: the sidebar flips only after the reply confirms.",
          group: "nightmare",
          palette: true,
          slash: { name: "nightmare-on" },
          run: async () => {
            const sid = runtime.currentSessionID()
            if (!sid) {
              toast(runtime, "no active session — open a session first", "info")
              return
            }
            await applyPluginSwitch(runtime, sid, false)
          },
        },
        {
          // Palette-only on purpose: the Markdown command file
          // commands/run_nightmare.md stays canonical. This entry must never
          // register a slash that could shadow it.
          id: "nightmare.runflow",
          title: "Nightmare: run flow (Markdown /run_nightmare is canonical)",
          description:
            "Show the /run_nightmare accept-prompt steps. No slash: the Markdown command file stays canonical.",
          group: "nightmare",
          palette: true,
          run: async () => {
            try {
              await context.ui.dialog.alert({
                title: "run_nightmare",
                message:
                  "Start the flow: 1) fork first 2) split the requirement into a todo list + expectedOutcome " +
                  "3) work with budget/context gates 4) assess on first clear. " +
                  "Canonical definition: commands/run_nightmare.md (server lane). This entry sets nothing server-side.",
              })
            } catch {
              /* dialog unavailable */
            }
          },
        },
      ],
    }))

    // Typed-command interception. The "/" menu is fed by SERVER commands
    // registered in index.ts (ctx.command), because this OpenCode version
    // lists those in the prompt. Selecting one leaves the text in the editor;
    // this layer catches Enter before submission and opens the native
    // dialog/switch instead, so the command never becomes a chat message.
    // No mode: off while the "/" menu or a dialog is open (same as quota).
    const typedCommands = new Set([
      "/nightmare-subagents",
      "/nightmare_settings_global",
      "/nightmare-settings-global",
      "/nightmare-settings",
      "/nightmare_settings",
      "/nightmare_stop",
      "/nightmare-stop",
      "/nightmare_quota",
      "/nightmare-quota",
      "/budget-refresh",
    ])
    context.keymap.layer(() => ({
      priority: 1,
      commands: [
        {
          bind: "return",
          run: () => {
            const editor = context.renderer.currentFocusedEditor
            if (!editor) return false
            const typed = editor.plainText.trim()
            if (!typedCommands.has(typed)) return false
            editor.clear()
            if (typed === "/nightmare-subagents") return openSubagents(runtime)
            if (
              typed === "/nightmare_settings_global" ||
              typed === "/nightmare-settings-global"
            ) {
              void openSettingsDialog(runtime, undefined, "global")
            } else if (typed === "/nightmare-settings" || typed === "/nightmare_settings") {
              void openSettingsDialog(runtime, undefined, "session")
            } else if (typed === "/nightmare_stop" || typed === "/nightmare-stop") {
              const sid = runtime.currentSessionID()
              if (!sid) toast(runtime, "no active session — open a session first", "info")
              else void applyPluginSwitch(runtime, sid, true)
            } else if (typed === "/budget-refresh") {
              void refreshBudgetUsage(runtime)
            } else {
              void openQuotaDialog(runtime)
            }
          },
        },
      ],
    }))

    return () => {
      for (const off of unsubscribers) {
        try {
          off()
        } catch {
          /* listener already gone */
        }
      }
      unslot()
      runtime.dispose()
    }
  },
})
