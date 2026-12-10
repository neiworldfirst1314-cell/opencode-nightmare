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
