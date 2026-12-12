// quota.ts — read-only balance/quota report from the @slkiser/opencode-quota
// on-disk provider cache (4G low-memory, zero runtime deps, no network).
//
// Data source (verified against @slkiser/opencode-quota@5.0.3):
//   <cache>/opencode/quota-provider-state/*.json
// Each file looks like:
//   { version, packageVersion, key, providerId, timestamp,
//     result: { attempted, entries: [...], errors: [...], ... } }
// Entry shapes already differ per provider (v5 canonical schema):
//   - kind "quantity" + quantity.decimal/unit  (e.g. deepseek balances)
//   - kind "percent" + percentRemaining + right (e.g. budget windows)
//   - kind "value" + value                      (e.g. spend / tokens / plan)
//   - legacy-ish entries without `kind` but with percentRemaining (opencode-go)
// We only READ, normalize a safe subset, and never re-implement HTTP adapters.
// `accounting.resultType` (balance/quota/budget/spend/usage/status) is kept so
// the report can put balance/budget/quota rows first.
//
// Honesty rules:
// - Missing/invalid fields are omitted, never invented (no fake zeros).
// - A missing/empty cache prints "run /quota once", not `0`.
// - Age is always the true age; > 6h additionally gets a `[stale]` marker.
// - Credential-ish strings are redacted defensively even though the normalized
//   fields never include credentials (statusDetails/diagnostics are dropped).
//
// Wiring into src/index.ts is done by the Orchestrator (this module does not
// self-register). See docs/QUOTA.md.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Directory name used by the @slkiser/opencode-quota provider cache. */
export const QUOTA_STATE_DIRNAME = "quota-provider-state"

/** Age above which a cached result is additionally marked stale (but shown). */
export const QUOTA_STALE_MS = 6 * 60 * 60 * 1000

/** Hard caps so a bloated cache dir cannot exhaust a 4G session. */
export const QUOTA_MAX_FILES = 300
export const QUOTA_MAX_FILE_BYTES = 512 * 1024

const MAX_DISPLAY_TEXT = 240
const MAX_QUOTA_PROVIDER_ID = 160

/** Normalized report entry (only fields present in the cache are kept). */
export interface QuotaEntry {
  name: string
  group?: string
  /** Raw `kind` when valid (quantity/percent/value/...), else inferred. */
  kind?: string
  /** Display value: raw `value`, or `decimal unit` for kind "quantity". */
  value?: string
  percentRemaining?: number
  right?: string
  resetTimeIso?: string
  /** accounting.resultType: balance/quota/budget/spend/usage/status/... */
  resultType?: string
}

/** Newest valid cache result for one providerId. */
export interface QuotaProviderSummary {
  providerId: string
  /** Epoch milliseconds, normalized from number or string; null = unknown. */
  timestamp: number | null
  /** now - timestamp at read time; null when timestamp is unknown. */
  ageMs: number | null
  entries: QuotaEntry[]
}

/** Result of scanning the cache dir (never throws for missing files). */
export interface QuotaStateSummary {
  stateDir: string
  /** true when the directory could be listed (even if empty). */
  exists: boolean
  /** JSON files actually examined (after the file cap). */
  scannedFiles: number
  /** Ignored files: unreadable, oversized, bad JSON, wrong shape, capped out. */
  skippedFiles: number
  providers: QuotaProviderSummary[]
}

export interface QuotaReadOptions {
  /** Injectable clock for tests/diagnostics. */
  now?: number
  maxFiles?: number
  maxFileBytes?: number
}

export interface QuotaFormatOptions {
  /** Case-insensitive substring filter on providerId. */
  provider?: string
}

export interface QuotaToolDeps {
  /** Explicit override (tests); otherwise resolved from env/platform. */
  stateDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Injectable clock for tests/diagnostics. */
  now?: () => number
}

export interface QuotaToolDef {
  description: string
  args: {
    type: "object"
    properties: {
      provider: { type: "string" }
      json: { type: "boolean" }
    }
    additionalProperties: false
  }
  execute: (args: Record<string, unknown>) => Promise<string>
}

// ---------------------------------------------------------------- redaction

const TOKEN_LIKE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi,
]

/** Defensive redaction for token-like strings (cache should hold none). */
export function redactQuotaText(value: string): string {
  let out = value
  for (const pattern of TOKEN_LIKE_PATTERNS) {
    out = out.replace(pattern, "[redacted]")
  }
  return out
}

function text(value: unknown, max = MAX_DISPLAY_TEXT): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const safe = redactQuotaText(trimmed)
  return safe.length > max ? `${safe.slice(0, max)}…` : safe
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

// ---------------------------------------------------------------- paths

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

/**
 * Resolve the quota-provider-state directory.
 * Precedence: NIGHTMARE_QUOTA_STATE_DIR, then XDG_CACHE_HOME, then the
 * platform cache dir. All joins use node:path (Windows-safe, no shell-outs).
 */
export function resolveQuotaStateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = firstNonEmpty(env.NIGHTMARE_QUOTA_STATE_DIR)
  if (override) return path.resolve(override)

  const xdgCache = firstNonEmpty(env.XDG_CACHE_HOME)
  if (xdgCache) return path.join(xdgCache, "opencode", QUOTA_STATE_DIRNAME)

  const home =
    firstNonEmpty(env.HOME, env.USERPROFILE) || os.homedir()

  let cacheBase: string
  if (platform === "win32") {
    cacheBase =
      firstNonEmpty(env.LOCALAPPDATA, env.APPDATA) || path.join(home, ".cache")
  } else {
    cacheBase = path.join(home, ".cache")
  }
  return path.join(cacheBase, "opencode", QUOTA_STATE_DIRNAME)
}

// ---------------------------------------------------------------- read

/** Normalize an epoch-ms timestamp from a number or a numeric/ISO string. */
export function normalizeQuotaTimestamp(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null
  }
  if (typeof value === "string") {
    const raw = value.trim()
    if (!raw) return null
    if (/^\d+$/.test(raw)) {
      const numeric = Number(raw)
      return Number.isFinite(numeric) && numeric > 0 ? numeric : null
    }
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function normalizeQuotaEntry(raw: unknown): QuotaEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>

  const name = text(entry.name)
  if (!name) return null

  const group = text(entry.group)
  const rawKind = text(entry.kind, 40)
  const right = text(entry.right)
  const resetTimeIso = text(entry.resetTimeIso, 80)
  const percentRemaining = finiteNumber(entry.percentRemaining)

  let value = text(entry.value)

  // v5 canonical quantity entries carry decimal + unit instead of `value`.
  // Composing "36.04 CNY" invents nothing: both parts are provider-reported.
  if (value === undefined && entry.kind === "quantity") {
    const quantity =
      entry.quantity && typeof entry.quantity === "object" && !Array.isArray(entry.quantity)
        ? (entry.quantity as Record<string, unknown>)
        : undefined
    const decimal =
      typeof quantity?.decimal === "number" && Number.isFinite(quantity.decimal)
        ? String(quantity.decimal)
        : text(quantity?.decimal, 40)
    if (decimal) {
      const unit =
        quantity?.unit && typeof quantity.unit === "object" && !Array.isArray(quantity.unit)
          ? text((quantity.unit as Record<string, unknown>).code, 20)
          : undefined
      value = unit ? `${decimal} ${unit}` : decimal
    }
  }

  let kind = rawKind
  if (!kind) {
    if (percentRemaining !== undefined) kind = "percent"
    else if (value !== undefined) kind = "value"
  }

  let resultType: string | undefined
  const accounting =
    entry.accounting && typeof entry.accounting === "object" && !Array.isArray(entry.accounting)
      ? (entry.accounting as Record<string, unknown>)
      : undefined
  const rawResultType = text(accounting?.resultType, 40)
  if (rawResultType) resultType = rawResultType

  const normalized: QuotaEntry = { name }
  if (group) normalized.group = group
  if (kind) normalized.kind = kind
  if (value !== undefined) normalized.value = value
  if (percentRemaining !== undefined) normalized.percentRemaining = percentRemaining
  if (right) normalized.right = right
  if (resetTimeIso) normalized.resetTimeIso = resetTimeIso
  if (resultType) normalized.resultType = resultType
  return normalized
}

interface ProviderCandidate {
  providerId: string
  timestamp: number | null
  entries: QuotaEntry[]
}

function isNewer(candidate: ProviderCandidate, current: ProviderCandidate): boolean {
  if (current.timestamp === null) return candidate.timestamp !== null
  if (candidate.timestamp === null) return false
  return candidate.timestamp > current.timestamp
}

/**
 * Scan a cache dir (sync, bounded) and return the newest valid result per
 * providerId. Missing dirs / unreadable files / invalid JSON are skipped,
 * never thrown; the caller renders the reason from the returned counters.
 */
export function readQuotaState(
  dir: string = resolveQuotaStateDir(),
  opts: QuotaReadOptions = {},
): QuotaStateSummary {
  const now =
    typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now()
  const maxFiles =
    typeof opts.maxFiles === "number" && Number.isFinite(opts.maxFiles) && opts.maxFiles > 0
      ? Math.floor(opts.maxFiles)
      : QUOTA_MAX_FILES
  const maxFileBytes =
    typeof opts.maxFileBytes === "number" &&
    Number.isFinite(opts.maxFileBytes) &&
    opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : QUOTA_MAX_FILE_BYTES

  const summary: QuotaStateSummary = {
    stateDir: dir,
    exists: false,
    scannedFiles: 0,
    skippedFiles: 0,
    providers: [],
  }

  let fileNames: string[]
  try {
    const dirents = fs.readdirSync(dir, { withFileTypes: true })
    summary.exists = true
    fileNames = dirents
      .filter((dirent) => dirent.isFile() && dirent.name.toLowerCase().endsWith(".json"))
      .map((dirent) => dirent.name)
      .sort()
  } catch {
    return summary // missing or unreadable directory: honest empty state
  }

  if (fileNames.length > maxFiles) {
    summary.skippedFiles += fileNames.length - maxFiles
    fileNames = fileNames.slice(0, maxFiles)
  }
  summary.scannedFiles = fileNames.length

  const newestByProvider = new Map<string, ProviderCandidate>()

  for (const fileName of fileNames) {
    const filePath = path.join(dir, fileName)
    let raw: string
    try {
      const info = fs.statSync(filePath)
      if (!info.isFile() || info.size <= 0 || info.size > maxFileBytes) {
        summary.skippedFiles += 1
        continue
      }
      raw = fs.readFileSync(filePath, "utf8")
    } catch {
      summary.skippedFiles += 1
      continue
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      summary.skippedFiles += 1
      continue
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      summary.skippedFiles += 1
      continue
    }

    const record = parsed as Record<string, unknown>
    const providerId = text(record.providerId, MAX_QUOTA_PROVIDER_ID)
    const result =
      record.result && typeof record.result === "object" && !Array.isArray(record.result)
        ? (record.result as Record<string, unknown>)
        : undefined
    if (!providerId || !result || !Array.isArray(result.entries)) {
      summary.skippedFiles += 1
      continue
    }

    const entries: QuotaEntry[] = []
    for (const rawEntry of result.entries) {
      const entry = normalizeQuotaEntry(rawEntry)
      if (entry) entries.push(entry)
    }

    const candidate: ProviderCandidate = {
      providerId,
      timestamp: normalizeQuotaTimestamp(record.timestamp),
      entries,
    }
    const current = newestByProvider.get(providerId)
    if (!current || isNewer(candidate, current)) {
      newestByProvider.set(providerId, candidate)
    }
  }

  summary.providers = [...newestByProvider.values()]
    .sort((a, b) => a.providerId.localeCompare(b.providerId))
    .map((candidate) => ({
      providerId: candidate.providerId,
      timestamp: candidate.timestamp,
      ageMs: candidate.timestamp === null ? null : now - candidate.timestamp,
      entries: candidate.entries,
    }))

  return summary
}

// ---------------------------------------------------------------- format

/** Human age; always the true age, even when stale. */
export function formatQuotaAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs)) return "age unknown"
  if (ageMs < 0) return "timestamp in the future (clock skew)"
  const seconds = Math.floor(ageMs / 1000)
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

const RESULT_TYPE_PRIORITY: Record<string, number> = {
  balance: 0,
  budget: 1,
  quota: 2,
  spend: 3,
  usage: 4,
  status: 5,
}

function entryPriority(entry: QuotaEntry): number {
  if (entry.resultType && entry.resultType in RESULT_TYPE_PRIORITY) {
    return RESULT_TYPE_PRIORITY[entry.resultType]
  }
  return 6
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return `${rounded}%`
}

function formatEntryLine(entry: QuotaEntry): string | null {
  const metric: string[] = []
  if (entry.value !== undefined) metric.push(entry.value)
  if (entry.percentRemaining !== undefined) {
    metric.push(`${formatPercent(entry.percentRemaining)} left`)
  }
  if (entry.right) metric.push(`(${entry.right})`)
  if (entry.resetTimeIso) metric.push(`resets ${entry.resetTimeIso}`)
  if (metric.length === 0) return null

  const tag = entry.resultType || entry.kind || "entry"
  const label = entry.group ? `${entry.group} / ${entry.name}` : entry.name
  return `  [${tag}] ${label}: ${metric.join(" · ")}`
}

function sortedEntries(entries: QuotaEntry[]): QuotaEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const diff = entryPriority(a.entry) - entryPriority(b.entry)
      return diff !== 0 ? diff : a.index - b.index
    })
    .map((wrapped) => wrapped.entry)
}

/**
 * Render an honest text report. Empty/missing state says so explicitly and
 * points at `/quota`; it never prints fabricated zeros.
 */
export function formatQuotaReport(
  summary: QuotaStateSummary,
  opts: QuotaFormatOptions = {},
): string {
  const filter = typeof opts.provider === "string" ? opts.provider.trim().toLowerCase() : ""
  const allProviders = summary.providers
  const providers = filter
    ? allProviders.filter((provider) => provider.providerId.toLowerCase().includes(filter))
    : allProviders

  if (!summary.exists) {
    return (
      `No quota cache directory at ${summary.stateDir} (missing or unreadable). ` +
      "Run /quota once with the @slkiser/opencode-quota plugin to populate it, then retry."
    )
  }

  if (providers.length === 0) {
    if (filter) {
      const available = allProviders.map((provider) => provider.providerId).join(", ")
      return (
        `No quota provider matched "${opts.provider?.trim() ?? filter}" in ${summary.stateDir}.` +
        (available ? ` Available: ${available}.` : " No cached providers found; run /quota once first.")
      )
    }
    if (summary.scannedFiles === 0) {
      return (
        `No quota cache files (*.json) in ${summary.stateDir}. ` +
        "Run /quota once with the @slkiser/opencode-quota plugin to populate it, then retry."
      )
    }
    return (
      `No valid quota cache entries in ${summary.stateDir} ` +
      `(${summary.skippedFiles} of ${summary.scannedFiles} file(s) ignored: unreadable, invalid JSON, ` +
      "or missing providerId/result.entries). Run /quota once to refresh, then retry."
    )
  }

  const lines: string[] = [`Quota cache (read-only): ${summary.stateDir}`]

  for (const provider of providers) {
    const stale =
      provider.ageMs !== null && Number.isFinite(provider.ageMs) && provider.ageMs > QUOTA_STALE_MS
    const freshness = `${formatQuotaAge(provider.ageMs)}${stale ? " [stale]" : ""}`
    lines.push(
      `Provider: ${provider.providerId} — updated ${freshness}, ${provider.entries.length} entr${
        provider.entries.length === 1 ? "y" : "ies"
      }`,
    )

    const rendered = sortedEntries(provider.entries)
      .map(formatEntryLine)
      .filter((line): line is string => line !== null)

    if (rendered.length === 0) {
      lines.push("  (no displayable values reported; fields omitted, not zero-filled)")
    } else {
      lines.push(...rendered)
    }
  }

  if (summary.skippedFiles > 0) {
    lines.push(
      `Note: ${summary.skippedFiles} cache file(s) ignored (unreadable/invalid/oversized or beyond cap).`,
    )
  }

  return lines.join("\n")
}

// ---------------------------------------------------------------- sidebar rows
//
// The compact right-rail rows live in a dependency-free module so the TUI
// bundle can import them without pulling node:fs/os/path. Re-exported here so
// the server lane and the regression suite have one entry point.
export { QUOTA_SIDEBAR_MAX, liveQuotaReport, liveQuotaRows, quotaSidebarRows } from "./quota-rows.js"
export type { LiveQuotaRowInput, QuotaSidebarRow } from "./quota-rows.js"

// ---------------------------------------------------------------- tool factory

/**
 * Read-only tool factory for registration in src/index.ts as `nightmare_quota`
 * (or similar). Never throws: missing dirs / parse errors are returned as text.
 */
export function createQuotaTool(deps: QuotaToolDeps = {}): QuotaToolDef {
  return {
    description:
      "Read-only quota/balance report from the @slkiser/opencode-quota on-disk provider cache. " +
      "No network calls, no writes, no credentials. Shows true cache age (stale >6h is marked); " +
      "an empty cache is reported honestly (run /quota once) instead of zero-filled.",
    args: {
      type: "object",
      properties: {
        provider: { type: "string" },
        json: { type: "boolean" },
      },
      additionalProperties: false,
    },
    execute: async (args) => {
      const input = args ?? {}
      try {
        const stateDir = deps.stateDir ?? resolveQuotaStateDir(deps.env, deps.platform)
        const now = typeof deps.now === "function" ? deps.now() : undefined
        const summary = readQuotaState(stateDir, { now })

        if (input.json === true) {
          return JSON.stringify(
            { stateDir: summary.stateDir, providers: summary.providers },
            null,
            2,
          )
        }

        const provider = typeof input.provider === "string" ? input.provider : undefined
        return formatQuotaReport(summary, { provider })
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        return `Quota report failed (read-only, nothing written): ${redactQuotaText(reason)}`
      }
    },
  }
}
