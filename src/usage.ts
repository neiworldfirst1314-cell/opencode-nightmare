// usage.ts — per-session usage / compact counting data layer (4G low-memory).
//
// Scope: pure in-memory counters only. No timers, no IO, no host calls.
// Wiring into index.ts event handlers is done by the Orchestrator (see docs/USAGE.md).
//
// Memory model: two Maps, each capped at 50 sessions with LRU refresh on
// access. Process restart zeroes all counts (in-memory only, no persistence).

export interface UsageTotals {
  tokens: number
  usd: number
}

export interface UsageStats extends UsageTotals {
  /** Successful compacts only. Incremented solely via incCompact() after host compact resolves. */
  compacts: number
}

export type BudgetUnit = "tokens" | "usd"
/** Raw config value (includes legacy "confirm"); normalized output never contains "confirm". */
export type OnExceededRaw = "warn" | "stop" | "confirm"
/** Effective verdict after confirm-semantics fix. No blocking fake-confirm exists. */
export type BudgetVerdict = "ok" | "warn" | "stop"

export interface BudgetInput {
  unit: BudgetUnit
  limit: number
  onExceeded: OnExceededRaw
}

export interface BudgetState {
  verdict: BudgetVerdict
  used: number
  limit: number
  unit: BudgetUnit
  /** Human-readable one-liner for sidebar / console.warn. Never claims to block when it doesn't. */
  text: string
  /** True when raw onExceeded was "confirm": no host confirm interaction exists, human must review. */
  needsHumanReview: boolean
}

/** Minimal read-only snapshot for sidebar polling. No full history is exposed. */
export interface SidebarUsageSnapshot extends UsageStats {
  sessionID: string
  budget: { used: number; limit: number; unit: BudgetUnit; verdict: BudgetVerdict } | null
}

const MAX_SESSIONS = 50

const usageBySession = new Map<string, UsageTotals>()
const compactBySession = new Map<string, number>()

function touch<K, V>(m: Map<K, V>, key: K): V | undefined {
  const v = m.get(key)
  if (v !== undefined) {
    // LRU: refresh recency on access.
    m.delete(key)
    m.set(key, v)
  }
  return v
}

function insertCapped<V>(m: Map<string, V>, key: string, value: V): void {
  if (m.has(key)) m.delete(key)
  m.set(key, value)
  while (m.size > MAX_SESSIONS) {
    const oldest = m.keys().next().value as string | undefined
    if (oldest === undefined) break
    m.delete(oldest)
  }
}

function cleanAmount(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0
}

function normalizeSessionID(sessionID: string): string {
  return typeof sessionID === "string" && sessionID ? sessionID : "default"
}

/** Rough token estimate for hosts that don't report usage (4 chars ≈ 1 token). */
export function estimateTokens(text: unknown): number {
  if (typeof text !== "string" || text.length === 0) return 0
  return Math.ceil(text.length / 4)
}

export interface ExtractedUsage {
  tokens: number
  usd: number
  /**
   * True when tokens did NOT come from an exact host numeric field:
   * either the len/4 estimate fallback, or nothing found at all (see
   * `unknown`). Downstream MUST label such values "~approx", never exact.
   */
  estimated: boolean
  /**
   * True when neither a host numeric token field nor fallback text existed,
   * so tokens == 0 is a placeholder — NOT a measurement. Downstream must
   * display it as unknown/~approx, never as an exact 0.
   */
  unknown: boolean
}

/**
 * Align with host `tool.execute.after` event properties (OpenCode v2.0.26).
 *
 * Tri-state parsing per value: number → taken as-is; numeric string →
 * parsed (floor for tokens); object → dug one level for known subfields
 * (input/output/reasoning/total/…) so nested `{ input, output }`,
 * `{ usage: { … } }`, and message/step envelope variants all resolve.
 * Non-numeric / negative / NaN / unparseable inputs count as "not found",
 * never as 0-exact.
 *
 * Priority: exact host numerics first; then the len/4 estimate fallback
 * from `output ?? result ?? text ?? content` strings (estimated=true);
 * otherwise tokens=0 with estimated=true + unknown=true (placeholder).
 * Host numbers are trusted as-is; estimated tokens are a heuristic and
 * must be labeled "~approx" downstream.
 */
function asNonNegInt(v: unknown): number | undefined {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) return undefined
    return Math.floor(v)
  }
  if (typeof v === "string") {
    const t = v.trim()
    if (!t) return undefined
    const n = Number(t)
    if (!Number.isFinite(n) || n < 0) return undefined
    return Math.floor(n)
  }
  return undefined
}

function asNonNegNum(v: unknown): number | undefined {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) return undefined
    return v
  }
  if (typeof v === "string") {
    const t = v.trim()
    if (!t) return undefined
    const n = Number(t)
    if (!Number.isFinite(n) || n < 0) return undefined
    return n
  }
  return undefined
}

/** Total-like keys: when present (numeric or nested), they win outright so parts are never double-counted. */
const TOTAL_TOKEN_KEYS = ["totalTokens", "total_tokens", "total", "tokens"] as const
/** Component keys summed only when no total-like key resolved. */
const PART_TOKEN_KEYS = [
  "input", "inputTokens", "input_tokens", "promptTokens", "prompt_tokens", "prompt",
  "output", "outputTokens", "output_tokens", "completionTokens", "completion_tokens", "completion",
  "reasoning", "reasoningTokens", "reasoning_tokens",
  "cached", "cacheRead", "cache_read", "cacheCreation", "cache_creation",
] as const
/** Envelope keys descended into as a last resort (message/step event variants). */
const NESTED_HOLDER_KEYS = ["usage", "tokenUsage", "tokens", "message", "step", "data", "payload", "metrics"] as const
const USD_KEYS = ["cost", "usd", "price", "totalCost", "total_cost", "amount"] as const

function exactTokensIn(value: unknown, depth: number): number | undefined {
  if (depth < 0) return undefined
  const direct = asNonNegInt(value)
  if (direct !== undefined) return direct
  if (value && typeof value === "object") {
    if (Array.isArray(value)) {
      let sum = 0
      let any = false
      for (const el of value) {
        const n = exactTokensIn(el, depth - 1)
        if (n !== undefined) { sum += n; any = true }
      }
      return any ? sum : undefined
    }
    const obj = value as Record<string, unknown>
    for (const k of TOTAL_TOKEN_KEYS) {
      if (k in obj) {
        const n = exactTokensIn(obj[k], depth - 1)
        if (n !== undefined) return n
      }
    }
    let sum = 0
    let any = false
    for (const k of PART_TOKEN_KEYS) {
      if (k in obj) {
        const n = exactTokensIn(obj[k], depth - 1)
        if (n !== undefined) { sum += n; any = true }
      }
    }
    if (any) return sum
    for (const k of NESTED_HOLDER_KEYS) {
      if (k in obj) {
        const n = exactTokensIn(obj[k], depth - 1)
        if (n !== undefined) return n
      }
    }
  }
  return undefined
}

function exactUsdIn(value: unknown, depth: number): number | undefined {
  if (depth < 0) return undefined
  if (value && typeof value === "object") {
    if (Array.isArray(value)) {
      for (const el of value) {
        const n = exactUsdIn(el, depth - 1)
        if (n !== undefined) return n
      }
      return undefined
    }
    const obj = value as Record<string, unknown>
    for (const k of USD_KEYS) {
      if (k in obj) {
        const n = asNonNegNum(obj[k])
        if (n !== undefined) return n
      }
    }
    for (const k of NESTED_HOLDER_KEYS) {
      if (k in obj) {
        const n = exactUsdIn(obj[k], depth - 1)
        if (n !== undefined) return n
      }
    }
    return undefined
  }
  return undefined
}

function firstTextIn(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    for (const k of ["output", "result", "text", "content"] as const) {
      if (typeof obj[k] === "string" && (obj[k] as string).length > 0) return obj[k] as string
    }
  }
  return undefined
}

export function extractUsageFromEvent(
  props: Record<string, unknown>,
): ExtractedUsage {
  const p = props ?? {}
  const tokens = exactTokensIn(p, 3)
  const usdRaw = exactUsdIn(p, 3)
  const usd = cleanAmount(usdRaw ?? 0)
  if (tokens !== undefined) return { tokens, usd, estimated: false, unknown: false }
  const text =
    firstTextIn((p as { output?: unknown }).output) ??
    firstTextIn((p as { result?: unknown }).result) ??
    firstTextIn((p as { text?: unknown }).text) ??
    firstTextIn((p as { content?: unknown }).content) ??
    firstTextIn((p as { message?: unknown }).message) ??
    firstTextIn((p as { step?: unknown }).step)
  if (text !== undefined) {
    return { tokens: estimateTokens(text), usd, estimated: true, unknown: false }
  }
  // Nothing parseable: placeholder 0 that must be shown as unknown/~approx.
  return { tokens: 0, usd, estimated: true, unknown: true }
}

/** Incrementally accumulate cost for one session. Never decrements; negatives clamped to 0. */
export function recordUsage(sessionID: string, tokens = 0, usd = 0): UsageTotals {
  const id = normalizeSessionID(sessionID)
  const cur = touch(usageBySession, id) ?? { tokens: 0, usd: 0 }
  cur.tokens += cleanAmount(tokens)
  cur.usd += cleanAmount(usd)
  insertCapped(usageBySession, id, cur)
  return { ...cur }
}

/**
 * Count one successful compact. Call ONLY after the host compact promise resolves.
 * Never call on failure / fallback-prompt paths — failed compacts must not count.
 */
export function incCompact(sessionID: string): number {
  const id = normalizeSessionID(sessionID)
  const next = (touch(compactBySession, id) ?? 0) + 1
  insertCapped(compactBySession, id, next)
  return next
}

/** Read-only compact count. Does not create entries; refreshes LRU only if present. */
export function getCompactCount(sessionID: string): number {
  return touch(compactBySession, normalizeSessionID(sessionID)) ?? 0
}

/** Read-only usage+compact snapshot. Does not create entries; refreshes LRU only if present. */
export function getUsageStats(sessionID: string): UsageStats {
  const id = normalizeSessionID(sessionID)
  const u = touch(usageBySession, id) ?? { tokens: 0, usd: 0 }
  const compacts = touch(compactBySession, id) ?? 0
  return { tokens: u.tokens, usd: u.usd, compacts }
}

/**
 * confirm-semantics fix: the host exposes no confirm interaction, so a raw
 * onExceeded:"confirm" MUST NOT pose as a blocking confirm gate. It is
 * normalized to verdict "warn" with needsHumanReview:true and copy that says
 * so explicitly. Only "stop" blocks (thrown by the caller); "warn" only logs.
 */
export function getBudgetState(budget: BudgetInput, sessionID: string): BudgetState {
  const id = normalizeSessionID(sessionID)
  const u = touch(usageBySession, id)
  const used = budget.unit === "usd" ? (u?.usd ?? 0) : (u?.tokens ?? 0)
  const { limit, unit } = budget
  if (used < limit) {
    return {
      verdict: "ok",
      used,
      limit,
      unit,
      text: `nightmare: budget ok (${unit} used=${used}/${limit}).`,
      needsHumanReview: false,
    }
  }
  if (budget.onExceeded === "stop") {
    return {
      verdict: "stop",
      used,
      limit,
      unit,
      text: `nightmare: budget exceeded (${unit} used=${used} limit=${limit}) — execution stopped.`,
      needsHumanReview: false,
    }
  }
  if (budget.onExceeded === "confirm") {
    // No host confirm UI exists: downgrade to warn, require human eyes, never claim to block.
    return {
      verdict: "warn",
      used,
      limit,
      unit,
      text:
        `nightmare: budget exceeded (${unit} used=${used}/${limit}) — ` +
        `no host confirm interaction exists, treated as warn: needs human review, not blocking.`,
      needsHumanReview: true,
    }
  }
  return {
    verdict: "warn",
    used,
    limit,
    unit,
    text: `nightmare: budget warn (${unit} used=${used}/${limit}).`,
    needsHumanReview: false,
  }
}

/**
 * Minimal read-only interface for sidebar polling. Returns one small snapshot
 * object per call (no full history, no live push). Safe to poll on an interval.
 */
export function getSidebarSnapshot(sessionID: string, budget?: BudgetInput): SidebarUsageSnapshot {
  const id = normalizeSessionID(sessionID)
  const stats = getUsageStats(id)
  if (!budget) return { sessionID: id, ...stats, budget: null }
  const st = getBudgetState(budget, id)
  return {
    sessionID: id,
    tokens: stats.tokens,
    usd: stats.usd,
    compacts: stats.compacts,
    budget: { used: st.used, limit: st.limit, unit: st.unit, verdict: st.verdict },
  }
}

/** Introspection for tests/diagnostics only. Not for sidebar hot paths. */
export function trackedSessionCount(): number {
  return Math.max(usageBySession.size, compactBySession.size)
}
