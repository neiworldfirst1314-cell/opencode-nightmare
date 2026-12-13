// usage.ts — per-session usage / compact counting data layer (4G low-memory).
//
// Scope: pure in-memory state only. No timers, no IO, no host calls.
// Wiring into index.ts event handlers is done by the Orchestrator (see docs/USAGE.md).
//
// Authoritative source (OpenCode v2.0.26):
// - `session.usage.updated` event / `session.get({sessionID})` → SessionInfo
//   carries the host's CUMULATIVE per-session `{ cost, tokens }` where
//   tokens = { input, output, reasoning, cache: { read, write } } (the same
//   buckets @slkiser/opencode-quota reads from session messages). This is a
//   snapshot, never a delta: recording it replaces the previous value so a
//   delivery/replay cannot double count.
// - `tool.execute.after` carries NO token fields on v2.0.26 (verified from
//   @opencode/plugin/dist/promise/tool.d.ts), so tool-output len/4 estimates
//   must never feed the budget when host totals exist.
// - `session.usage.recorded` (source title|compaction) is AUXILIARY usage that
//   the host keeps outside SessionInfo.tokens; it is intentionally not added
//   to the snapshot (adding it would disagree with the host's own totals and
//   risk double counting once the host includes it in a future release).
//
// Memory model: three Maps, each capped at 50 sessions with LRU refresh on
// access. Process restart zeroes all counts (in-memory only, no persistence).

export interface UsageTotals {
  tokens: number
  usd: number
}

/** Host token buckets (input/output/reasoning + cache read/write). */
export interface TokenBuckets {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

/** Host-reported cumulative session usage (snapshot; replaces, never adds). */
export interface HostUsageSnapshot {
  cost: number
  tokens: TokenBuckets
}

/**
 * Where a number came from:
 * - "host": session.get / session.usage.updated cumulative snapshot.
 * - "estimate": legacy in-memory counters, used only on hosts without
 *   session.get (tool-output len/4 heuristic). Approximate by construction.
 * - "none": no measurement at all. `tokens === 0` is a placeholder here and
 *   MUST NOT be displayed as a measured 0.
 */
export type UsageSource = "host" | "estimate" | "none"

export interface AuthoritativeUsage extends UsageTotals {
  source: UsageSource
  /** true = measured (host or recorded fallback); false = no data yet. */
  known: boolean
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
  /** Where `used` came from; "none" means unknown (used is a 0 placeholder). */
  source: UsageSource
  /** false when no measurement exists at all — never render unknown as a measured 0. */
  known: boolean
  /** Human-readable one-liner for sidebar / console.warn. Never claims to block when it doesn't. */
  text: string
  /** True when raw onExceeded was "confirm": no host confirm interaction exists, human must review. */
  needsHumanReview: boolean
}

/** Minimal read-only snapshot for sidebar polling. No full history is exposed. */
export interface SidebarUsageSnapshot extends UsageStats {
  sessionID: string
  source: UsageSource
  known: boolean
  /** Host cumulative buckets when reported (null = unknown, not zero). */
  host: HostUsageSnapshot | null
  budget: {
    used: number
    limit: number
    unit: BudgetUnit
    verdict: BudgetVerdict
    source: UsageSource
    known: boolean
  } | null
}

const MAX_SESSIONS = 50

const usageBySession = new Map<string, UsageTotals>()
const compactBySession = new Map<string, number>()
const hostUsageBySession = new Map<string, HostUsageSnapshot>()
/**
 * Per-session consumption baseline (tokens/usd) set by /budget-refresh.
 * The gate reads host cumulative totals, so clearing an in-memory counter is
 * not enough: the baseline is subtracted from the live snapshot. Persisted by
 * index.ts so a reconnect cannot resurrect the old consumption. Separate map
 * and LRU from the raw snapshots on purpose (a baseline must not evict usage).
 */
const baselineBySession = new Map<string, UsageTotals>
/**
 * Delegated child-session consumption, summed by index.ts from the host's
 * session tree (a subagent is its own session; the parent snapshot never
 * includes it). Added on top of the parent's own authoritative read so the
 * budget gate and the sidebar account for real spend, not just the root turn.
 * Kept separate from the baseline: /budget-refresh clears the root's own
 * consumption, not the children that already ran.
 */
const subtreeBySession = new Map<string, UsageTotals>()
/**
 * Subtree consumption at the last /budget-refresh. Delegated children are
 * already spent, so a reset must move their baseline too — otherwise the row
 * would go back to the old total on the next session.list sync.
 */
const subtreeBaselineBySession = new Map<string, UsageTotals>()

/** Replace the cached subtree totals for one session (index.ts refresh). */
export function setSubtreeUsage(sessionID: string, tokens: number, usd: number): UsageTotals {
  const id = normalizeSessionID(sessionID)
  const v = { tokens: cleanAmount(Number(tokens)), usd: cleanAmount(Number(usd)) }
  insertCapped(subtreeBySession, id, v)
  return { ...v }
}

/** Current cached subtree totals (0/0 when never refreshed). */
export function getSubtreeUsage(sessionID: string): UsageTotals {
  const v = touch(subtreeBySession, normalizeSessionID(sessionID))
  return v ? { ...v } : { tokens: 0, usd: 0 }
}

/** Subtree totals counted at the last /budget-refresh (0/0 when never reset). */
export function getSubtreeBaseline(sessionID: string): UsageTotals {
  const v = subtreeBaselineBySession.get(normalizeSessionID(sessionID))
  return v ? { ...v } : { tokens: 0, usd: 0 }
}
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

function numOrZero(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0
  if (typeof v === "string") {
    const t = v.trim()
    if (!t) return 0
    const n = Number(t)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  return 0
}

/**
 * Normalize the host token shape into the five quota buckets. Missing or
 * non-numeric fields become 0; the CALLER decides whether the presence of a
 * `tokens` object counts as a measurement (see recordHostUsage).
 */
export function normalizeTokenBuckets(value: unknown): TokenBuckets {
  const t = (value && typeof value === "object" ? value : {}) as Record<string, unknown>
  const cache = (t.cache && typeof t.cache === "object" ? t.cache : {}) as Record<string, unknown>
  return {
    input: Math.floor(numOrZero(t.input)),
    output: Math.floor(numOrZero(t.output)),
    reasoning: Math.floor(numOrZero(t.reasoning)),
    cache: {
      read: Math.floor(numOrZero(cache.read)),
      write: Math.floor(numOrZero(cache.write)),
    },
  }
}

/**
 * Total tokens exactly as @opencode/schema TokenUsage.total and
 * @slkiser/opencode-quota's totalTokenBuckets do: all five buckets summed.
 * Cache read/write are real consumption, not a duplicate of `input`.
 */
export function totalTokenBuckets(tokens: TokenBuckets): number {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

/** One row of the per-model usage table (quota-style breakdown). */
export interface ModelUsageLine {
  providerID: string
  modelID: string
  /** Five host buckets summed over this model's assistant messages. */
  tokens: TokenBuckets
  total: number
  usd: number
  /** Assistant messages counted for this model. */
  messages: number
}

/**
 * Aggregate per-model usage from `session.context({sessionID})` messages.
 *
 * Pure and tolerant: only `type === "assistant"` entries with a `model`
 * `{ providerID, id }` are counted; `tokens`/`cost` are optional and missing
 * values contribute nothing (never a fabricated 0 row beyond the model itself).
 * Rows are sorted by total tokens desc, then provider/model for stable output.
 * The result is derived on demand — nothing is cached here.
 */
export function aggregateModelUsage(messages: unknown): ModelUsageLine[] {
  if (!Array.isArray(messages)) return []
  const byKey = new Map<string, ModelUsageLine>()
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const msg = m as Record<string, unknown>
    if (msg.type !== "assistant") continue
    const model = msg.model
    if (!model || typeof model !== "object") continue
    const ref = model as Record<string, unknown>
    const providerID = typeof ref.providerID === "string" ? ref.providerID : ""
    const modelID = typeof ref.id === "string" ? ref.id : ""
    if (!providerID || !modelID) continue
    const key = `${providerID}/${modelID}`
    const row = byKey.get(key) ?? {
      providerID,
      modelID,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      total: 0,
      usd: 0,
      messages: 0,
    }
    const t = msg.tokens
    if (t && typeof t === "object") {
      const b = normalizeTokenBuckets(t)
      row.tokens.input += b.input
      row.tokens.output += b.output
      row.tokens.reasoning += b.reasoning
      row.tokens.cache.read += b.cache.read
      row.tokens.cache.write += b.cache.write
    }
    if (typeof msg.cost === "number" && Number.isFinite(msg.cost)) row.usd += msg.cost
    row.messages += 1
    byKey.set(key, row)
  }
  const rows = [...byKey.values()]
  for (const r of rows) r.total = totalTokenBuckets(r.tokens)
  rows.sort((a, b) =>
    b.total - a.total ||
    a.providerID.localeCompare(b.providerID) ||
    a.modelID.localeCompare(b.modelID),
  )
  return rows
}

function cloneHostUsage(s: HostUsageSnapshot): HostUsageSnapshot {
  return {
    cost: s.cost,
    tokens: {
      input: s.tokens.input,
      output: s.tokens.output,
      reasoning: s.tokens.reasoning,
      cache: { read: s.tokens.cache.read, write: s.tokens.cache.write },
    },
  }
}

/**
 * Record a HOST CUMULATIVE snapshot (session.get / session.usage.updated).
 * Replaces the previous value — never adds — so event replay or repeated
 * status reads cannot double count. A missing/non-object token payload is
 * "no data": nothing is stored (returns the previous snapshot or null) so an
 * absent host measurement can never masquerade as a measured 0.
 */
export function recordHostUsage(sessionID: string, cost: unknown, tokens: unknown): HostUsageSnapshot | null {
  const id = normalizeSessionID(sessionID)
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) {
    return getHostUsage(id)
  }
  const snapshot: HostUsageSnapshot = {
    cost: cleanAmount(typeof cost === "number" ? cost : Number(cost)),
    tokens: normalizeTokenBuckets(tokens),
  }
  insertCapped(hostUsageBySession, id, snapshot)
  return cloneHostUsage(snapshot)
}

/** Read-only host snapshot. null = host has not reported yet (unknown, NOT zero). */
export function getHostUsage(sessionID: string): HostUsageSnapshot | null {
  const v = touch(hostUsageBySession, normalizeSessionID(sessionID))
  return v ? cloneHostUsage(v) : null
}

/**
 * Raw authoritative read (no /budget-refresh baseline applied). Used by the
 * reset itself so the baseline captures the true host total at that moment.
 */
function rawAuthoritativeUsage(sessionID: string): AuthoritativeUsage {
  const id = normalizeSessionID(sessionID)
  const host = getHostUsage(id)
  if (host) {
    return {
      tokens: totalTokenBuckets(host.tokens),
      usd: host.cost,
      source: "host",
      known: true,
    }
  }
  const est = touch(usageBySession, id)
  if (est) {
    return { tokens: est.tokens, usd: est.usd, source: "estimate", known: true }
  }
  return { tokens: 0, usd: 0, source: "none", known: false }
}

/**
 * Single read used by the budget gate and the sidebar:
 * host snapshot first (authoritative), then legacy recorded counters, else
 * unknown. Host values are NEVER added to the estimate counters.
 * A /budget-refresh baseline is subtracted (clamped at 0), so consumption
 * restarts from zero without changing soft/hard limits.
 */
export function getAuthoritativeUsage(sessionID: string): AuthoritativeUsage {
  const id = normalizeSessionID(sessionID)
  const raw = rawAuthoritativeUsage(id)
  const baseline = baselineBySession.get(id)
  const subtree = subtreeBySession.get(id)
  const subtreeBaseline = subtreeBaselineBySession.get(id)
  const selfTokens = baseline ? Math.max(0, raw.tokens - baseline.tokens) : raw.tokens
  const selfUsd = baseline ? Math.max(0, raw.usd - baseline.usd) : raw.usd
  const childTokens = Math.max(0, (subtree?.tokens ?? 0) - (subtreeBaseline?.tokens ?? 0))
  const childUsd = Math.max(0, (subtree?.usd ?? 0) - (subtreeBaseline?.usd ?? 0))
  if (childTokens === 0 && childUsd === 0) {
    if (!baseline) return raw
    return { tokens: selfTokens, usd: selfUsd, source: raw.source, known: raw.known }
  }
  // Delegated children are host sessions too: when the root reading is unknown
  // but the subtree measured something, the combined total is measured.
  return {
    tokens: selfTokens + childTokens,
    usd: selfUsd + childUsd,
    source: raw.source === "none" ? "host" : raw.source,
    known: raw.known || childTokens > 0 || childUsd > 0,
  }
}

/** Current /budget-refresh baseline, or null when this session was never reset. */
export function getUsageBaseline(sessionID: string): UsageTotals | null {
  const v = baselineBySession.get(normalizeSessionID(sessionID))
  return v ? { ...v } : null
}

/** Restore a persisted baseline (index.ts startup). Returns the stored value. */
export function setUsageBaseline(
  sessionID: string,
  tokens: number,
  usd: number,
  subtreeTokens = 0,
  subtreeUsd = 0,
): UsageTotals {
  const id = normalizeSessionID(sessionID)
  const baseline = { tokens: cleanAmount(Number(tokens)), usd: cleanAmount(Number(usd)) }
  insertCapped(baselineBySession, id, baseline)
  // Always restore the child half too, including explicit zeros: a stale
  // nonzero subtree baseline must not survive a reload/reset with zero child
  // spend (otherwise child usage would silently stop counting).
  insertCapped(subtreeBaselineBySession, id, {
    tokens: cleanAmount(Number(subtreeTokens)),
    usd: cleanAmount(Number(subtreeUsd)),
  })
  return { ...baseline }
}

/**
 * /budget-refresh data step: capture the current raw usage as the new baseline.
 * The caller must also clear the sticky hard-kill marker (budget.ts) and
 * persist the returned baseline (session-state.ts) — this layer is memory-only.
 */
export function resetUsage(sessionID: string): {
  baseline: UsageTotals
  subtreeBaseline: UsageTotals
  before: AuthoritativeUsage
} {
  const id = normalizeSessionID(sessionID)
  const before = rawAuthoritativeUsage(id)
  const baseline = { tokens: before.tokens, usd: before.usd }
  insertCapped(baselineBySession, id, baseline)
  // Delegated spend is already real: move its baseline to "now" as well, so a
  // reset really starts from zero instead of snapping back on the next sync.
  const subtree = { ...getSubtreeUsage(id) }
  insertCapped(subtreeBaselineBySession, id, subtree)
  return { baseline: { ...baseline }, subtreeBaseline: { ...subtree }, before }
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

/**
 * Legacy incremental counters. FALLBACK ONLY: on OpenCode v2.0.26 the host's
 * cumulative `session.get` / `session.usage.updated` snapshot is authoritative
 * (see getAuthoritativeUsage); callers must not feed tool-output estimates
 * here while that host source exists. Never decrements; negatives clamp to 0.
 */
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
 * Host-aware usage phrase for budget copy. Unknown is never printed as 0.
 * "host" = measured cumulative session totals; "est." = legacy fallback.
 */
function usagePhrase(unit: BudgetUnit, used: number, source: UsageSource): string {
  if (source === "host") return `host ${unit} used=${used}`
  if (source === "estimate") return `est. ${unit} used=${used}`
  return `${unit} used unknown`
}

/**
 * confirm-semantics fix: the host exposes no confirm interaction, so a raw
 * onExceeded:"confirm" MUST NOT pose as a blocking confirm gate. It is
 * normalized to verdict "warn" with needsHumanReview:true and copy that says
 * so explicitly. Only "stop" blocks (thrown by the caller); "warn" only logs.
 */
export function getBudgetState(budget: BudgetInput, sessionID: string): BudgetState {
  const id = normalizeSessionID(sessionID)
  const auth = getAuthoritativeUsage(id)
  const used = budget.unit === "usd" ? auth.usd : auth.tokens
  const { limit, unit } = budget
  const phrase = usagePhrase(unit, used, auth.source)
  const unknownNote = auth.known ? "" : " — no host usage data yet; unmeasured, gate stays open (not a measured 0)"
  if (used < limit) {
    return {
      verdict: "ok",
      used,
      limit,
      unit,
      source: auth.source,
      known: auth.known,
      text: `nightmare: budget ok (${phrase}/${limit})${unknownNote}.`,
      needsHumanReview: false,
    }
  }
  if (budget.onExceeded === "stop") {
    return {
      verdict: "stop",
      used,
      limit,
      unit,
      source: auth.source,
      known: auth.known,
      text: `nightmare: budget exceeded (${phrase} limit=${limit}) — execution stopped.`,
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
      source: auth.source,
      known: auth.known,
      text:
        `nightmare: budget exceeded (${phrase}/${limit}) — ` +
        `no host confirm interaction exists, treated as warn: needs human review, not blocking.`,
      needsHumanReview: true,
    }
  }
  return {
    verdict: "warn",
    used,
    limit,
    unit,
    source: auth.source,
    known: auth.known,
    text: `nightmare: budget warn (${phrase}/${limit}).`,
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
  const auth = getAuthoritativeUsage(id)
  const host = getHostUsage(id)
  if (!budget) {
    return { sessionID: id, ...stats, source: auth.source, known: auth.known, host, budget: null }
  }
  const st = getBudgetState(budget, id)
  return {
    sessionID: id,
    tokens: auth.tokens,
    usd: auth.usd,
    compacts: stats.compacts,
    source: auth.source,
    known: auth.known,
    host,
    budget: {
      used: st.used,
      limit: st.limit,
      unit: st.unit,
      verdict: st.verdict,
      source: st.source,
      known: st.known,
    },
  }
}

/** Introspection for tests/diagnostics only. Not for sidebar hot paths. */
export function trackedSessionCount(): number {
  return Math.max(usageBySession.size, compactBySession.size, hostUsageBySession.size)
}
