// quota-live.ts — live balance/quota read for OpenAI-compatible providers.
//
// Why: src/quota.ts only reads the @slkiser/opencode-quota on-disk cache. When
// that plugin is not installed the sidebar has nothing to show, and the cache
// carries no `remaining balance` row for aggregator providers at all.
//
// The DaseinAI-compatible gateways expose `GET {baseURL}/usage`:
//   { isValid, mode, planName, unit, remaining, balance?,
//     subscription: { weekly_limit_usd, weekly_usage_usd,
//                     monthly_limit_usd, monthly_usage_usd, expires_at },
//     usage: { today: { total_tokens, actual_cost, cost, requests } },
//     daily_usage: [...], model_stats: [...] }
// We normalize only the balance/quota subset, never the daily history.
//
// Honesty rules (same as quota.ts):
// - No key / no baseURL: the provider is skipped, not reported as zero.
// - Any HTTP/network failure is surfaced as an error string, never guessed.
// - The API key never leaves this module: errors are redacted before storage.
// - Numbers are stored exactly as the provider returned them.
//
// No timers: refresh happens lazily when a reader asks and the TTL expired.
// All IO is guarded so a broken state dir cannot break the plugin.

import fs from "node:fs"
import path from "node:path"

export const QUOTA_LIVE_VERSION = 1
export const QUOTA_LIVE_TTL_MS = 60_000
export const QUOTA_LIVE_TIMEOUT_MS = 8_000
export const QUOTA_LIVE_MAX_PROVIDERS = 12

export interface QuotaLiveTarget {
  providerId: string
  baseURL: string
  apiKey: string
}

export interface QuotaLiveWindow {
  used?: number
  limit?: number
  resetAt?: string
}

export interface QuotaLiveToday {
  tokens?: number
  cost?: number
  requests?: number
}

export interface QuotaLiveProvider {
  providerId: string
  ok: boolean
  /** Provider-reported remaining credit (USD or `unit`). */
  remaining?: number
  /** Wallet balance when the provider reports one separately. */
  balance?: number
  unit?: string
  plan?: string
  valid?: boolean
  weekly?: QuotaLiveWindow
  monthly?: QuotaLiveWindow
  today?: QuotaLiveToday
  /** Short, redacted failure reason. */
  error?: string
  fetchedAt: string
}

export interface QuotaLiveState {
  version: number
  fetchedAt: string
  providers: QuotaLiveProvider[]
}

export interface QuotaLiveSnapshot extends QuotaLiveState {
  /** True when the snapshot is older than the TTL (a refresh has been scheduled). */
  stale: boolean
  /** True while a refresh is in flight. */
  refreshing: boolean
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : undefined
}

/** Strip anything that looks like a credential from an error string. */
export function redactLiveError(raw: string): string {
  return raw
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, "Bearer ***")
    .replace(/[A-Za-z0-9_-]{32,}/g, "***")
    .slice(0, 240)
}

/** Normalize one provider payload. Exported for tests. */
export function normalizeUsagePayload(
  providerId: string,
  payload: unknown,
  fetchedAt: string,
): QuotaLiveProvider {
  const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null
  if (!rec) {
    return { providerId, ok: false, error: "unreadable payload", fetchedAt }
  }
  const sub =
    rec.subscription && typeof rec.subscription === "object"
      ? (rec.subscription as Record<string, unknown>)
      : null
  const usage =
    rec.usage && typeof rec.usage === "object" ? (rec.usage as Record<string, unknown>) : null
  const today =
    usage && usage.today && typeof usage.today === "object"
      ? (usage.today as Record<string, unknown>)
      : null

  const provider: QuotaLiveProvider = {
    providerId,
    ok: true,
    fetchedAt,
  }
  const remaining = finite(rec.remaining)
  if (remaining !== undefined) provider.remaining = remaining
  const balance = finite(rec.balance)
  if (balance !== undefined) provider.balance = balance
  const unit = text(rec.unit)
  if (unit) provider.unit = unit
  const plan = text(rec.planName)
  if (plan) provider.plan = plan
  if (rec.isValid === true || rec.isValid === false) provider.valid = rec.isValid

  // Only assign fields that actually exist: an explicit `undefined` property
  // is not a JSON value and the RPC schema rejects the whole reply
  // ("Expected JSON value at [live]").
  if (sub) {
    const weekly: QuotaLiveWindow = {}
    const weeklyUsed = finite(sub.weekly_usage_usd)
    const weeklyLimit = finite(sub.weekly_limit_usd)
    const weeklyReset = text(sub.weekly_window_start)
    if (weeklyUsed !== undefined) weekly.used = weeklyUsed
    if (weeklyLimit !== undefined) weekly.limit = weeklyLimit
    if (weeklyReset) weekly.resetAt = weeklyReset
    if (Object.keys(weekly).length > 0) provider.weekly = weekly

    const monthly: QuotaLiveWindow = {}
    const monthlyUsed = finite(sub.monthly_usage_usd)
    const monthlyLimit = finite(sub.monthly_limit_usd)
    if (monthlyUsed !== undefined) monthly.used = monthlyUsed
    if (monthlyLimit !== undefined) monthly.limit = monthlyLimit
    if (Object.keys(monthly).length > 0) provider.monthly = monthly
  }

  if (today) {
    const daily: QuotaLiveToday = {}
    const todayTokens = finite(today.total_tokens)
    const todayCost = finite(today.actual_cost) ?? finite(today.cost)
    const todayRequests = finite(today.requests)
    if (todayTokens !== undefined) daily.tokens = todayTokens
    if (todayCost !== undefined) daily.cost = todayCost
    if (todayRequests !== undefined) daily.requests = todayRequests
    if (Object.keys(daily).length > 0) provider.today = daily
  }

  if (provider.remaining === undefined && provider.balance === undefined && !provider.weekly && !provider.monthly && !provider.today) {
    return { providerId, ok: false, error: "no balance/quota fields in payload", fetchedAt }
  }
  return provider
}

/** Read provider targets from a parsed opencode.json-shaped object. */
export function providersFromConfig(config: unknown): QuotaLiveTarget[] {
  const rec = config && typeof config === "object" ? (config as Record<string, unknown>) : null
  const providers = rec && rec.provider && typeof rec.provider === "object" ? (rec.provider as Record<string, unknown>) : null
  if (!providers) return []
  const out: QuotaLiveTarget[] = []
  for (const [providerId, raw] of Object.entries(providers)) {
    if (out.length >= QUOTA_LIVE_MAX_PROVIDERS) break
    if (!raw || typeof raw !== "object") continue
    const options = (raw as Record<string, unknown>).options
    if (!options || typeof options !== "object") continue
    const opts = options as Record<string, unknown>
    const baseURL = typeof opts.baseURL === "string" ? opts.baseURL.trim() : ""
    const apiKey = typeof opts.apiKey === "string" ? opts.apiKey.trim() : ""
    if (!baseURL || !apiKey) continue
    if (!/^https?:\/\//i.test(baseURL)) continue
    out.push({ providerId, baseURL: baseURL.replace(/\/+$/, ""), apiKey })
  }
  return out
}

async function fetchOne(target: QuotaLiveTarget, timeoutMs: number): Promise<QuotaLiveProvider> {
  const fetchedAt = new Date().toISOString()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${target.baseURL}/usage`, {
      method: "GET",
      headers: { authorization: `Bearer ${target.apiKey}`, accept: "application/json" },
      signal: controller.signal,
    })
    if (!response.ok) {
      return {
        providerId: target.providerId,
        ok: false,
        error: `HTTP ${response.status}`,
        fetchedAt,
      }
    }
    const payload: unknown = await response.json()
    return normalizeUsagePayload(target.providerId, payload, fetchedAt)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      providerId: target.providerId,
      ok: false,
      error: redactLiveError(message),
      fetchedAt,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** One concurrent pass over every target. Never throws. */
export async function fetchLiveQuota(
  targets: readonly QuotaLiveTarget[],
  opts: { timeoutMs?: number } = {},
): Promise<QuotaLiveProvider[]> {
  const timeoutMs = Math.max(500, Math.floor(opts.timeoutMs ?? QUOTA_LIVE_TIMEOUT_MS))
  const sliced = targets.slice(0, QUOTA_LIVE_MAX_PROVIDERS)
  const settled = await Promise.allSettled(sliced.map((target) => fetchOne(target, timeoutMs)))
  return settled.map((result, index) => {
    if (result.status === "fulfilled") return result.value
    return {
      providerId: sliced[index]?.providerId ?? "unknown",
      ok: false,
      error: redactLiveError(result.reason instanceof Error ? result.reason.message : String(result.reason)),
      fetchedAt: new Date().toISOString(),
    }
  })
}

function loadState(file: string): QuotaLiveState | null {
  try {
    const raw = fs.readFileSync(file, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    const rec = parsed as Record<string, unknown>
    if (!Array.isArray(rec.providers)) return null
    const providers = rec.providers.filter(
      (p): p is QuotaLiveProvider => !!p && typeof p === "object" && typeof (p as QuotaLiveProvider).providerId === "string",
    )
    return {
      version: QUOTA_LIVE_VERSION,
      fetchedAt: typeof rec.fetchedAt === "string" ? rec.fetchedAt : new Date(0).toISOString(),
      providers,
    }
  } catch {
    return null
  }
}

function saveState(file: string, state: QuotaLiveState): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch {
    /* cache write failure must never break a request */
  }
}

export interface LiveQuotaReader {
  snapshot(): QuotaLiveSnapshot
  /** Force a refresh (resolves when the pass finished). */
  refresh(): Promise<QuotaLiveSnapshot>
  /** Replace the provider list source (config hot reload). */
  setTargets(targets: readonly QuotaLiveTarget[]): void
}

/**
 * Lazy, TTL-based live quota reader.
 * `snapshot()` never blocks: it returns the last known state and schedules a
 * background refresh when the TTL expired (single-flight).
 */
export function createLiveQuota(opts: {
  cacheFile: string
  targets?: readonly QuotaLiveTarget[]
  ttlMs?: number
  timeoutMs?: number
}): LiveQuotaReader {
  const ttlMs = Math.max(5_000, Math.floor(opts.ttlMs ?? QUOTA_LIVE_TTL_MS))
  const timeoutMs = Math.max(500, Math.floor(opts.timeoutMs ?? QUOTA_LIVE_TIMEOUT_MS))
  let targets = [...(opts.targets ?? [])]
  let state: QuotaLiveState =
    loadState(opts.cacheFile) ?? { version: QUOTA_LIVE_VERSION, fetchedAt: new Date(0).toISOString(), providers: [] }
  let inflight: Promise<QuotaLiveSnapshot> | null = null

  const age = (): number => {
    const at = Date.parse(state.fetchedAt)
    return Number.isFinite(at) ? Date.now() - at : Number.POSITIVE_INFINITY
  }

  const run = async (): Promise<QuotaLiveSnapshot> => {
    if (targets.length === 0) {
      return { ...state, stale: false, refreshing: false }
    }
    const providers = await fetchLiveQuota(targets, { timeoutMs })
    state = { version: QUOTA_LIVE_VERSION, fetchedAt: new Date().toISOString(), providers }
    saveState(opts.cacheFile, state)
    return { ...state, stale: false, refreshing: false }
  }

  return {
    snapshot() {
      const stale = age() > ttlMs
      if (stale && !inflight && targets.length > 0) {
        inflight = run().finally(() => {
          inflight = null
        })
      }
      return { ...state, stale, refreshing: inflight !== null }
    },
    refresh() {
      if (!inflight) {
        inflight = run().finally(() => {
          inflight = null
        })
      }
      return inflight
    },
    setTargets(next) {
      targets = [...next]
    },
  }
}
