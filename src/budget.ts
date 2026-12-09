// budget.ts — dual-track budget gate (4G low-memory).
//
// Scope: pure in-memory kill markers only. No timers, no IO, no host calls,
// zero runtime deps. Usage COUNTERS ARE NOT duplicated here — all token/usd
// numbers are read live from usage.ts (getAuthoritativeUsage: host cumulative
// snapshot first, legacy counters as an explicit "est." fallback); this module
// only adds soft/hard verdict semantics + a killed-session set on top.
// Import direction is one-way: budget.ts → usage.ts (never index.ts), so
// there is no import cycle (usage.ts never imports budget.ts).
//
// Memory model: two INDEPENDENT Maps — usage counters (≤50 sessions LRU) and
// kill markers (≤500 sessions LRU, deliberately far larger so usage pressure
// can never evict a kill: the sticky kill marker is a bypass, always checked
// FIRST before any usage read). Both are single-process in-memory only:
// process restart zeroes kill markers AND usage counters (no persistence) —
// see docs/BUDGET.md boundaries.

import { getAuthoritativeUsage } from "./usage.js"
import type { BudgetUnit, UsageSource } from "./usage.js"

export type { BudgetUnit }

export interface BudgetTrack {
  limit: number
  unit: BudgetUnit
}

export interface DualBudgetConfig {
  soft: BudgetTrack
  hard: BudgetTrack
}

export interface SoftState {
  /** True once used >= limit. Never blocks — caller only logs. */
  exceeded: boolean
  used: number
  limit: number
  unit: BudgetUnit
  /** "host" = host cumulative totals; "estimate" = legacy fallback; "none" = unknown. */
  source: UsageSource
  /** false = no measurement (used is a placeholder; never render it as a real 0). */
  known: boolean
  text: string
}

export interface HardState {
  /** True once used >= limit. Caller MUST throw + refuse all further tools. */
  exceeded: boolean
  used: number
  limit: number
  unit: BudgetUnit
  /** True when this session was terminated by the hard track (sticky marker). */
  killed: boolean
  source: UsageSource
  known: boolean
  text: string
}

export interface DualBudgetState {
  soft: SoftState
  hard: HardState
  /** Shortcut for state.hard.killed. */
  killed: boolean
}

export const DEFAULT_SOFT: BudgetTrack = { limit: 100_000, unit: "tokens" }
export const DEFAULT_HARD: BudgetTrack = { limit: 200_000, unit: "tokens" }

const MAX_SESSIONS = 50

/**
 * Kill-marker cap: intentionally far larger than usage (500 vs 50) so the
 * sticky kill marker survives usage-LRU churn — LRU bypass for safety.
 * Single-process semantics: restart clears this map (no persistence).
 */
const KILLED_MAX_SESSIONS = 500

/** Sessions terminated by the hard track. Value is a marker only (always 1). Independent map — never shares usage eviction. */
const killedBySession = new Map<string, number>()

function normalizeSessionID(sessionID: string): string {
  return typeof sessionID === "string" && sessionID ? sessionID : "default"
}

function touchKilled(id: string): boolean {
  const v = killedBySession.get(id)
  if (v !== undefined) {
    // LRU: refresh recency on access.
    killedBySession.delete(id)
    killedBySession.set(id, v)
    return true
  }
  return false
}

function cleanLimit(n: unknown, fb: number, unit: BudgetUnit): number {
  const v = typeof n === "number" ? n : Number(n)
  if (!Number.isFinite(v) || (v as number) <= 0) return fb
  // Tokens are integers; USD limits are commonly fractional (e.g. $0.25).
  // Flooring USD to 0 used to turn every sub-$1 hard limit into an instant kill.
  return unit === "usd" ? Math.round((v as number) * 1e6) / 1e6 : Math.floor(v as number)
}

function cleanTrack(t: unknown, fb: BudgetTrack): BudgetTrack {
  const r = (t ?? {}) as Partial<BudgetTrack>
  const unit: BudgetUnit = r.unit === "usd" ? "usd" : r.unit === "tokens" ? "tokens" : fb.unit
  return { limit: cleanLimit(r.limit, fb.limit, unit), unit }
}

/**
 * Clamp helper for loadConfig (Orchestrator merges the call into index.ts).
 * Sanitizes both tracks and enforces hard >= soft ONLY when both tracks share
 * the same unit; with mixed units (e.g. soft in tokens, hard in usd) the two
 * limits are incomparable and are left as sanitized.
 */
export function clampDualBudget(soft: unknown, hard: unknown): DualBudgetConfig {
  const s = cleanTrack(soft, DEFAULT_SOFT)
  const h = cleanTrack(hard, DEFAULT_HARD)
  if (s.unit === h.unit && h.limit < s.limit) h.limit = s.limit
  return { soft: s, hard: h }
}

/** Read-only sticky marker. Refreshes LRU only if present; never creates entries. */
export function isKilled(sessionID: string): boolean {
  return touchKilled(normalizeSessionID(sessionID))
}

/** Mark a session terminated. LRU-capped at 500 sessions (oldest evicted). Single-process: restart clears. */
export function markKilled(sessionID: string): void {
  const id = normalizeSessionID(sessionID)
  if (killedBySession.has(id)) killedBySession.delete(id)
  killedBySession.set(id, 1)
  while (killedBySession.size > KILLED_MAX_SESSIONS) {
    const oldest = killedBySession.keys().next().value as string | undefined
    if (oldest === undefined) break
    killedBySession.delete(oldest)
  }
}

/** Clear the sticky kill marker (used by /budget-refresh). Returns true when one existed. */
export function clearKilled(sessionID: string): boolean {
  return killedBySession.delete(normalizeSessionID(sessionID))
}

/** Throw when the session was already terminated by the hard track. */
export function assertNotKilled(sessionID: string): void {
  const id = normalizeSessionID(sessionID)
  if (touchKilled(id)) {
    throw new Error(
      `nightmare: session "${id}" already terminated by hard budget — all further tool execution refused (including commit). ` +
        `Run /budget-refresh to clear this session's consumption and the kill marker (soft/hard limits stay unchanged).`,
    )
  }
}

function usedFor(unit: BudgetUnit, sessionID: string): { used: number; source: UsageSource; known: boolean } {
  const auth = getAuthoritativeUsage(sessionID)
  return {
    used: unit === "usd" ? auth.usd : auth.tokens,
    source: auth.source,
    known: auth.known,
  }
}

function usagePhrase(unit: BudgetUnit, used: number, source: UsageSource): string {
  if (source === "host") return `host ${unit} used=${used}`
  if (source === "estimate") return `est. ${unit} used=${used}`
  return `${unit} used unknown`
}

function unknownNote(known: boolean): string {
  return known ? "" : " — no host usage data yet; unmeasured, gate stays open (not a measured 0)"
}

/**
 * Soft track: reference only. Returns exceeded=true once used >= limit, but
 * the caller MUST NOT throw — it only logs text and lets the model decide
 * whether to continue or converge scope.
 */
export function checkSoft(soft: BudgetTrack, sessionID: string): SoftState {
  const id = normalizeSessionID(sessionID)
  const t = cleanTrack(soft, DEFAULT_SOFT)
  const { used, source, known } = usedFor(t.unit, id)
  const phrase = usagePhrase(t.unit, used, source)
  if (used < t.limit) {
    return {
      exceeded: false,
      used,
      limit: t.limit,
      unit: t.unit,
      source,
      known,
      text: `nightmare: soft budget ok (${phrase}/${t.limit}; reference only)${unknownNote(known)}.`,
    }
  }
  return {
    exceeded: true,
    used,
    limit: t.limit,
    unit: t.unit,
    source,
    known,
    text:
      `nightmare: soft budget reached (${phrase}/${t.limit}) — ` +
      `reference only: consider converging scope; the model decides whether to ` +
      `continue. Not blocking.`,
  }
}

/**
 * Hard track: blocking. Returns exceeded=true once used >= limit AND records
 * the sticky kill marker (so later before-gates refuse even before re-reading
 * counters). The caller MUST throw state.text to end the task; every later
 * tool call (including commit) is refused via isKilled/assertNotKilled.
 *
 * Safety: unknown usage (source "none") never blocks — there is no measured
 * evidence — and the copy says so instead of pretending used=0 is a reading.
 */
export function checkHard(hard: BudgetTrack, sessionID: string): HardState {
  const id = normalizeSessionID(sessionID)
  const t = cleanTrack(hard, DEFAULT_HARD)
  if (touchKilled(id)) {
    const { used, source, known } = usedFor(t.unit, id)
    return {
      exceeded: true,
      used,
      limit: t.limit,
      unit: t.unit,
      killed: true,
      source,
      known,
      text:
        `nightmare: session "${id}" already terminated by hard budget ` +
        `(${usagePhrase(t.unit, used, source)}/${t.limit}${unknownNote(known)}) — all further tool execution refused (including commit). ` +
        `Run /budget-refresh to clear this session's consumption and the kill marker (soft/hard limits stay unchanged).`,
    }
  }
  const { used, source, known } = usedFor(t.unit, id)
  if (used < t.limit) {
    return {
      exceeded: false,
      used,
      limit: t.limit,
      unit: t.unit,
      killed: false,
      source,
      known,
      text: `nightmare: hard budget ok (${usagePhrase(t.unit, used, source)}/${t.limit}${unknownNote(known)}).`,
    }
  }
  markKilled(id)
  return {
    exceeded: true,
    used,
    limit: t.limit,
    unit: t.unit,
    killed: true,
    source,
    known,
    text:
      `nightmare: hard budget exceeded (${usagePhrase(t.unit, used, source)}/${t.limit}) — ` +
      `task terminated; all further tool execution is refused (including commit). ` +
      `Run /budget-refresh to clear this session's consumption and the kill marker (soft/hard limits stay unchanged).`,
  }
}

/** Combined read. Kill is prioritized: checkHard runs FIRST (it may set the kill marker as a side effect, see above). */
export function getBudgetDualState(cfg: DualBudgetConfig, sessionID: string): DualBudgetState {
  const id = normalizeSessionID(sessionID)
  const hard = checkHard(cfg.hard, id)
  const soft = checkSoft(cfg.soft, id)
  return { soft, hard, killed: hard.killed }
}

/** Introspection for tests/diagnostics only. Not for gate hot paths. */
export function killedSessionCount(): number {
  return killedBySession.size
}
