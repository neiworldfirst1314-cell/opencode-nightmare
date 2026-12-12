// quota-rows.ts — compact right-rail rows for the quota cache.
//
// Deliberately dependency-free (no node:fs/os/path): this module is imported by
// BOTH the server lane (src/quota.ts re-exports it) and the TUI bundle
// (src/tui.tsx), so it must never drag server runtime into the client.
//
// Honesty rules match src/quota.ts: a missing or empty cache says so and points
// at `/quota`; a provider with no displayable fields says "no values". Nothing
// is zero-filled or invented. True cache age is always shown, and anything
// older than QUOTA_STALE_MS is marked stale.

/** The subset of a normalized entry this module needs (structural subset of QuotaEntry). */
export interface QuotaRowEntry {
  value?: string
  percentRemaining?: number
  resultType?: string
}

/** Structural subset of QuotaProviderSummary. */
export interface QuotaRowProvider {
  providerId: string
  ageMs: number | null
  entries: QuotaRowEntry[]
}

/** Structural subset of QuotaStateSummary. */
export interface QuotaRowSummary {
  exists: boolean
  providers: QuotaRowProvider[]
}

/** One compact line for the TUI right rail. Values are pre-formatted display text. */
export interface QuotaSidebarRow {
  /** Provider id, or a short marker ("cache") when there is nothing to show. */
  label: string
  /** Pre-formatted primary value plus true cache age. */
  value: string
  tone: "normal" | "muted" | "warning"
}

/** Structural subset of QuotaLiveProvider (see src/quota-live.ts). */
export interface LiveQuotaRowInput {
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

/** "31.55" / "1.2k" — keep the rail narrow, never invent precision. */
function formatAmount(value: number): string {
  if (!Number.isFinite(value)) return ""
  const abs = Math.abs(value)
  if (abs >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`
  if (abs >= 10_000) return `${Math.round(value / 1_000)}k`
  if (abs >= 100) return String(Math.round(value))
  return String(Math.round(value * 100) / 100)
}

function formatMoney(value: number, unit?: string): string {
  if (!Number.isFinite(value)) return ""
  const abs = Math.abs(value)
  // Balance/quota money keeps cents: "$30.78" is the real number, "$31" is not.
  const amount =
    abs >= 1_000_000
      ? `${Math.round(value / 100_000) / 10}M`
      : abs >= 10_000
        ? `${Math.round(value / 1_000)}k`
        : value.toFixed(2).replace(/\.00$/, "")
  const code = (unit ?? "USD").toUpperCase()
  if (code === "USD") return `$${amount}`
  return `${amount} ${code}`
}

/** Balance first (wallet), then remaining credit. */
function liveHeadline(provider: LiveQuotaRowInput): string | null {
  const unit = provider.unit
  if (provider.balance !== undefined) return `${formatMoney(provider.balance, unit)} left`
  if (provider.remaining !== undefined) return `${formatMoney(provider.remaining, unit)} left`
  return null
}

/** "wk 68/100" when a weekly window is reported; monthly is the fallback. */
function liveWindow(provider: LiveQuotaRowInput): string | null {
  const window = provider.weekly ?? provider.monthly
  if (!window) return null
  const prefix = provider.weekly ? "wk" : "mo"
  const used = window.used !== undefined ? formatAmount(window.used) : ""
  const limit = window.limit !== undefined ? formatAmount(window.limit) : ""
  if (used && limit) return `${prefix} ${used}/${limit}`
  if (limit) return `${prefix} ${limit} cap`
  if (used) return `${prefix} ${used} used`
  return null
}

/**
 * Plain-text companion for the `/nightmare_quota` report dialog: the live
 * provider probe, one line per provider. Same honesty rules as the rows —
 * a failed probe says so, nothing is invented.
 */
export function liveQuotaReport(
  providers: readonly LiveQuotaRowInput[],
  fetchedAt: string,
): string {
  if (providers.length === 0) {
    return "live provider probe: no provider with baseURL + apiKey in opencode.json (nothing to query)."
  }
  const lines = [`live provider probe (${fetchedAt}):`]
  for (const provider of providers) {
    if (!provider.ok) {
      lines.push(`- ${provider.providerId}: unavailable${provider.error ? ` (${provider.error})` : ""}`)
      continue
    }
    const parts: string[] = []
    if (provider.balance !== undefined) parts.push(`balance ${formatMoney(provider.balance, provider.unit)}`)
    if (provider.remaining !== undefined) parts.push(`remaining ${formatMoney(provider.remaining, provider.unit)}`)
    if (provider.plan) parts.push(`plan ${provider.plan}`)
    if (provider.weekly) {
      const used = provider.weekly.used !== undefined ? formatAmount(provider.weekly.used) : ""
      const limit = provider.weekly.limit !== undefined ? formatAmount(provider.weekly.limit) : ""
      if (used && limit) parts.push(`weekly ${used}/${limit}`)
      else if (limit) parts.push(`weekly cap ${limit}`)
      else if (used) parts.push(`weekly ${used} used`)
    }
    if (provider.monthly) {
      const used = provider.monthly.used !== undefined ? formatAmount(provider.monthly.used) : ""
      const limit = provider.monthly.limit !== undefined ? formatAmount(provider.monthly.limit) : ""
      if (used && limit) parts.push(`monthly ${used}/${limit}`)
      else if (limit) parts.push(`monthly cap ${limit}`)
      else if (used) parts.push(`monthly ${used} used`)
    }
    if (provider.today?.cost !== undefined) {
      parts.push(`today ${formatMoney(provider.today.cost, provider.unit)}`)
    }
    lines.push(`- ${provider.providerId}: ${parts.length > 0 ? parts.join(" · ") : "no values"}`)
  }
  return lines.join("\n")
}

/**
 * Build the sidebar's live QUOTA rows (pure: no IO, no timers).
 * One row per provider that answered or failed; a failed provider says
 * "unavailable" instead of a fake zero. Providers beyond `max` collapse.
 */
export function liveQuotaRows(
  providers: readonly LiveQuotaRowInput[],
  opts: { max?: number } = {},
): QuotaSidebarRow[] {
  const requested = Math.floor(opts.max ?? QUOTA_SIDEBAR_MAX)
  const max = Number.isFinite(requested)
    ? Math.max(1, Math.min(QUOTA_SIDEBAR_MAX, requested))
    : QUOTA_SIDEBAR_MAX
  const shown = providers.slice(0, max)
  const rows: QuotaSidebarRow[] = []
  for (const provider of shown) {
    if (!provider.ok) {
      rows.push({ label: provider.providerId, value: "unavailable", tone: "muted" })
      continue
    }
    const parts: string[] = []
    const headline = liveHeadline(provider)
    if (headline) parts.push(headline)
    const window = liveWindow(provider)
    if (window) parts.push(window)
    if (parts.length === 0 && provider.today?.cost !== undefined) {
      const cost = formatMoney(provider.today.cost, provider.unit)
      if (cost) parts.push(`${cost} today`)
    }
    rows.push({
      label: provider.providerId,
      value: parts.length > 0 ? parts.join(" · ") : "no values",
      tone: parts.length > 0 ? "normal" : "muted",
    })
  }
  const hidden = providers.length - shown.length
  if (hidden > 0) {
    rows.push({
      label: "",
      value: `+${hidden} more provider${hidden === 1 ? "" : "s"}`,
      tone: "muted",
    })
  }
  return rows
}

/** Right-rail row cap: the host sidebar is ~35 columns, not a report page. */
export const QUOTA_SIDEBAR_MAX = 3

/** Age above which a cached result is additionally marked stale (but shown). */
export const QUOTA_ROW_STALE_MS = 6 * 60 * 60 * 1000

const RESULT_TYPE_PRIORITY: Record<string, number> = {
  balance: 0,
  budget: 1,
  quota: 2,
  spend: 3,
  usage: 4,
  status: 5,
}

function entryPriority(entry: QuotaRowEntry): number {
  if (entry.resultType && entry.resultType in RESULT_TYPE_PRIORITY) {
    return RESULT_TYPE_PRIORITY[entry.resultType]
  }
  return 6
}

function sortedEntries(entries: QuotaRowEntry[]): QuotaRowEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const diff = entryPriority(a.entry) - entryPriority(b.entry)
      return diff !== 0 ? diff : a.index - b.index
    })
    .map((wrapped) => wrapped.entry)
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100) / 100}%`
}

/** Human age, e.g. "5m ago" / "3h ago" / "2d ago". */
function formatAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return ""
  const minutes = Math.floor(ageMs / 60000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/** First displayable metric of the highest-priority entry, or null. */
function shortEntryValue(entries: QuotaRowEntry[]): string | null {
  for (const entry of sortedEntries(entries)) {
    if (entry.value !== undefined && entry.value !== "") return entry.value
    if (entry.percentRemaining !== undefined) {
      return `${formatPercent(entry.percentRemaining)} left`
    }
  }
  return null
}

/**
 * Build the sidebar's QUOTA rows (pure: no IO, no timers, no state).
 * - Missing/empty cache: one honest row pointing at `/quota`, never `0`.
 * - Otherwise one row per provider (capped), primary metric + true age;
 *   a stale provider is marked and toned as a warning.
 * - Providers beyond the cap collapse into a single `+N more` row.
 */
export function quotaSidebarRows(
  summary: QuotaRowSummary,
  opts: { max?: number } = {},
): QuotaSidebarRow[] {
  const requested = Math.floor(opts.max ?? QUOTA_SIDEBAR_MAX)
  const max = Number.isFinite(requested)
    ? Math.max(1, Math.min(QUOTA_SIDEBAR_MAX, requested))
    : QUOTA_SIDEBAR_MAX

  if (!summary.exists) {
    return [{ label: "cache", value: "missing · run /quota", tone: "muted" }]
  }
  if (summary.providers.length === 0) {
    return [{ label: "cache", value: "empty · run /quota", tone: "muted" }]
  }

  const rows: QuotaSidebarRow[] = []
  const shown = summary.providers.slice(0, max)
  for (const provider of shown) {
    const stale =
      provider.ageMs !== null && Number.isFinite(provider.ageMs) && provider.ageMs > QUOTA_ROW_STALE_MS
    const age = formatAge(provider.ageMs).replace(" ago", "")
    const primary = shortEntryValue(provider.entries)
    const parts: string[] = []
    if (primary) parts.push(primary)
    if (age) parts.push(age)
    if (stale) parts.push("stale")
    rows.push({
      label: provider.providerId,
      value: parts.length > 0 ? parts.join(" · ") : "no values",
      tone: stale ? "warning" : primary ? "normal" : "muted",
    })
  }

  const hidden = summary.providers.length - shown.length
  if (hidden > 0) {
    rows.push({
      label: "",
      value: `+${hidden} more provider${hidden === 1 ? "" : "s"}`,
      tone: "muted",
    })
  }
  return rows
}
