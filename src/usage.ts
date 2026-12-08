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
  /** True when tokens came from the len/4 estimate fallback instead of a host numeric field. */
  estimated: boolean
}

/**
 * Align with host `tool.execute.after` event properties (see index.ts ~344-349).
 * Trusted numeric fields, in priority order:
 *   tokens ← p.tokens (number only)
 *   usd    ← p.cost ?? p.usd (number only)
 * Fallback (estimated=true): tokens ← estimateTokens(p.output ?? p.result) when
 * both are strings; otherwise 0. Non-numeric / negative / NaN inputs → 0.
 *
 * Boundary: host numbers are trusted as-is (no validation against ground truth);
 * estimated tokens are a len/4 heuristic and must be labeled as such downstream.
 */
export function extractUsageFromEvent(
  props: Record<string, unknown>,
): ExtractedUsage {
  const p = props ?? {}
  const rawTokens = (p as { tokens?: unknown }).tokens
  const rawCost = (p as { cost?: unknown }).cost
  const rawUsd = (p as { usd?: unknown }).usd
  let tokens = typeof rawTokens === "number" ? cleanAmount(rawTokens) : 0
  let estimated = false
  if (typeof rawTokens !== "number") {
    const out = (p as { output?: unknown }).output
    const res = (p as { result?: unknown }).result
    const text = typeof out === "string" ? out : typeof res === "string" ? res : undefined
    if (text !== undefined) {
      tokens = estimateTokens(text)
      estimated = true
    }
  }
  const costNum = typeof rawCost === "number" ? rawCost : typeof rawUsd === "number" ? rawUsd : 0
  return { tokens, usd: cleanAmount(costNum), estimated }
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
