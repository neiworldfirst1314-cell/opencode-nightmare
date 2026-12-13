// settings-rpc.ts — server/TUI shared settings + status + mirror RPC (OpenCode v2.0.26).
//
// - Contract (`NIGHTMARE_RPC`) is a plain JSON-Schema object: zero runtime npm
//   imports (only `import type`), so both the server lane (`src/index.ts`) and
//   the TUI lane (`src/tui.tsx`) can share it without a runtime dependency.
// - Validation/application are pure functions; live mutation + tool refresh
//   stay in `src/index.ts` (the only writer). TUI never writes server state
//   except through these RPC methods.
// - Mirror worker runs HERE (server side): same-session `generate` (no inbox,
//   no agent loop, tokens stay on the parent), JSON parse, then
//   `applyMirrorResult(parentSID)` directly — never a child session, so the
//   summary can never land on the wrong session.
// - Evidence discipline: pendingDistill excerpts + real USER messages only
//   (`user.text`, assistant `text` parts). Tool outputs / reasoning are NOT
//   preference evidence and are excluded.
// - No timers, no polling. State maps are ≤50-entry LRU, in-memory only:
//   process restart resets everything (same boundary as usage/budget).
import type { Rpc } from "@opencode/plugin/rpc"
import {
  getCompactCount,
  getAuthoritativeUsage,
  getHostUsage,
  getSubtreeBaseline,
  getSubtreeUsage,
  recordHostUsage,
  totalTokenBuckets,
} from "./usage.js"
import type { UsageSource, ModelUsageLine } from "./usage.js"
import { checkSoft, checkHard } from "./budget.js"
import type { BudgetTrack } from "./budget.js"
import { remaining, setDeadline, clearDeadline } from "./clock.js"
import type { SetDeadlineInput } from "./clock.js"
import { pendingDistill, clearExcerpts } from "./preferences.js"
import { getPersona } from "./persona.js"
import { applyMirrorResult, buildMirrorTask } from "./agents/mirror.js"
import type { MirrorTarget } from "./agents/mirror.js"
import { MAX_FIX_ROUNDS_CAP } from "./agents/assesser.js"
import { defaultTodoStore } from "./todo.js"

// ---------------------------------------------------------------- contract

export const NIGHTMARE_RPC_ID = "opencode-nightmare" as const

/** Hard cap for concurrently RUNNING subagents (total spawned is not capped). */
export const MAX_SUBAGENT_CONCURRENCY = 5

const sessionOnlySchema = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const trackSchema = {
  type: "object",
  properties: {
    limit: { type: "number", exclusiveMinimum: 0 },
    unit: { type: "string", enum: ["tokens", "usd"] },
  },
  required: ["limit", "unit"],
  additionalProperties: false,
} as const

const settingsPatchSchema = {
  type: "object",
  properties: {
    /** "session" (default) = this conversation only; "global" = persisted defaults. */
    scope: { type: "string", enum: ["session", "global"] },
    sessionID: { type: "string" },
    permissionsMode: { type: "string", enum: ["sandbox", "full"] },
    refineAfterAccept: { type: "boolean" },
    mirrorTarget: { type: "string", enum: ["persona", "prefs", "both"] },
    mirrorModel: { type: "string", maxLength: 200 },
    orchestratorPersona: { type: "string", maxLength: 4000 },
    budgetSoft: trackSchema,
    budgetHard: trackSchema,
    subagentConcurrency: { type: "integer", minimum: 1, maximum: MAX_SUBAGENT_CONCURRENCY },
    /** Assesser rework ceiling: 0 = never rework, up to MAX_FIX_ROUNDS_CAP. */
    maxFixRounds: { type: "integer", minimum: 0, maximum: MAX_FIX_ROUNDS_CAP },
    disabledTools: { type: "array", items: { type: "string", maxLength: 64 } },
    context: {
      type: "object",
      properties: {
        warnAt: { type: "number", minimum: 0, maximum: 1 },
        forceAt: { type: "number", minimum: 0, maximum: 1 },
        action: { type: "string", enum: ["ask", "compact"] },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} as const

const clockSetSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    afterMs: { type: "number" },
    atEpochMs: { type: "number" },
    label: { type: "string" },
    runID: { type: "string" },
    confirm: { type: "boolean" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const anyObjectSchema = { type: "object" } as const

const sessionToggleSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    disabled: { type: "boolean" },
  },
  required: ["disabled"],
  additionalProperties: false,
} as const

/** Portable RPC contract shared by server (`ctx.rpc.register`) and TUI (`client.rpc`). */
export const NIGHTMARE_RPC = {
  id: NIGHTMARE_RPC_ID,
  methods: {
    "settings.get": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, scope: { type: "string", enum: ["session", "global"] } },
        additionalProperties: false,
      },
      output: anyObjectSchema,
    },
    "settings.set": { input: settingsPatchSchema, output: anyObjectSchema },
    "status.get": { input: sessionOnlySchema, output: anyObjectSchema },
    // Read-only: fork snapshot + where this session sits in the host session tree.
    "fork.view": { input: sessionOnlySchema, output: anyObjectSchema },
    "session.set": { input: sessionToggleSchema, output: anyObjectSchema },
    "clock.set": { input: clockSetSchema, output: anyObjectSchema },
    "clock.clear": { input: sessionOnlySchema, output: anyObjectSchema },
    "tools.list": {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: anyObjectSchema,
    },
    "budget.reset": { input: sessionOnlySchema, output: anyObjectSchema },
    "quota.get": {
      input: {
        type: "object",
        properties: { provider: { type: "string" }, json: { type: "boolean" } },
        additionalProperties: false,
      },
      output: anyObjectSchema,
    },
    "mirror.trigger": { input: sessionOnlySchema, output: anyObjectSchema },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

export type NightmareRpcId = typeof NIGHTMARE_RPC_ID

// TUI-facing fork/session-structure view (types only; the builder is server-side).
export type { ForkView, ForkSnapshotSummary, ForkTreeNode } from "./fork-view.js"

// ---------------------------------------------------------------- shared snapshot types (both lanes; TUI validates at runtime)

export interface BudgetTrackSnapshot {
  limit: number
  unit: "tokens" | "usd"
  used: number
  exceeded: boolean
  /** "host" = host cumulative; "estimate" = legacy fallback; "none" = unknown. */
  source: UsageSource
  /** false = no measurement yet; `used` is a placeholder, never a measured 0. */
  known: boolean
}

export interface ClockSnapshot {
  exists: boolean
  deadlineAt: number | null
  remainingMs: number
  overdue: boolean
  human: string
}

export type MirrorStateName = "idle" | "running" | "ok" | "skipped" | "failed"

export interface MirrorStatusSnapshot {
  state: MirrorStateName
  note: string
  at: number | null
}

export interface TodoSnapshot {
  total: number
  done: number
  cleared: boolean
}

export interface CumulativeUsageSnapshot {
  cost: number
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
  /** input+output+reasoning+cache.read+cache.write (host TokenUsage.total). */
  total: number
}

export interface SettingsSnapshot {
  permissionsMode: "sandbox" | "full"
  refineAfterAccept: boolean
  mirrorTarget: MirrorTarget
  /** "providerID/modelID" used only by Mirror; null = inherit the session model. */
  mirrorModel: string | null
  /** Persona text injected ONLY into the orchestrator agent's system prompt ("" = none). */
  orchestratorPersona: string
  /** Concurrently running subagents (1..5). Total spawned over the task is NOT capped. */
  subagentConcurrency: number
  /** Assesser rework ceiling (0..MAX_FIX_ROUNDS_CAP; 0 = never rework). */
  maxFixRounds: number
  /** Tools refused before execution. Default `["question"]` for unattended automation. */
  disabledTools: string[]
  budget: { soft: BudgetTrack; hard: BudgetTrack }
  context: { warnAt: number; forceAt: number; action: "ask" | "compact" }
}

export interface StatusSnapshot {
  sessionID: string
  /** Authoritative usage: host cumulative when known, else explicit fallback. */
  usage: {
    tokens: number
    usd: number
    compacts: number
    source: UsageSource
    known: boolean
  }
  /** Host-reported cumulative totals (session.get / usage.updated); null = unknown (not 0). */
  cumulative: CumulativeUsageSnapshot | null
  /**
   * Delegated child-session spend folded into `usage` (a subagent is its own
   * session). 0/0 when nothing was delegated or the tree was not readable.
   */
  subtree: { tokens: number; usd: number }
  budget: { soft: BudgetTrackSnapshot; hard: BudgetTrackSnapshot }
  context: { warnAt: number; forceAt: number; action: "ask" | "compact" }
  clock: ClockSnapshot
  mirror: MirrorStatusSnapshot
  todo: TodoSnapshot | null
  /** true = the plugin is switched off for this session (denylist still enforced). */
  disabled: boolean
  /** Per-model usage (quota-style). Empty = no host context scan available yet. */
  models: ModelUsageLine[]
  /** "host" = session.context scanned; "none" = unavailable/not read yet. */
  modelsSource: "host" | "none"
  /** Epoch ms of the last successful per-model scan (null = never). */
  modelsAt: number | null
}

// ---------------------------------------------------------------- validation (pure)

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function cleanMode(v: unknown): "sandbox" | "full" | undefined {
  return v === "full" ? "full" : v === "sandbox" ? "sandbox" : undefined
}

function cleanTarget(v: unknown): MirrorTarget | undefined {
  return v === "persona" || v === "prefs" || v === "both" ? v : undefined
}

function cleanBool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined
}

/** Concurrently running subagents: integer 1..5; anything else is rejected (not silently clamped). */
function cleanSubagentConcurrency(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : Number(v)
  if (!Number.isInteger(n) || n < 1 || n > MAX_SUBAGENT_CONCURRENCY) return undefined
  return n
}

/** Assesser rework ceiling: integer 0..MAX_FIX_ROUNDS_CAP (0 = never rework). */
function cleanFixRounds(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : Number(v)
  if (!Number.isInteger(n) || n < 0 || n > MAX_FIX_ROUNDS_CAP) return undefined
  return n
}

const TOOL_NAME_RE = /^[A-Za-z0-9_.:\/-]{1,64}$/
/** Disabled-tool list: trim, dedupe, reject the whole list on any invalid entry. `[]` clears. */
function cleanToolList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: string[] = []
  for (const raw of v) {
    if (typeof raw !== "string") return undefined
    const t = raw.trim()
    if (!t) continue
    if (!TOOL_NAME_RE.test(t)) return undefined
    if (!out.includes(t)) out.push(t)
  }
  if (out.length > 64) return undefined
  return out
}

const MODEL_REF_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/
const PERSONA_MAX = 4000

/** "providerID/modelID" → normalized; ""/null → null (inherit); invalid → undefined. */
function cleanModelRef(v: unknown): string | null | undefined {
  if (v === null) return null
  if (typeof v !== "string") return undefined
  const s = v.trim()
  if (!s) return null
  if (s.length > 200 || !MODEL_REF_RE.test(s)) return undefined
  return s
}

/** Persona text: trim, ≤4000 chars. Empty string clears. Over-limit → refused, never truncated. */
function cleanPersonaText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const s = v.trim()
  if (s.length > PERSONA_MAX) return undefined
  return s
}

function cleanTrack(v: unknown): BudgetTrack | undefined {
  if (!isRecord(v)) return undefined
  const limit = typeof v.limit === "number" ? v.limit : Number(v.limit)
  if (!Number.isFinite(limit) || limit <= 0) return undefined
  if (v.unit !== "tokens" && v.unit !== "usd") return undefined
  return { limit: Math.floor(limit), unit: v.unit }
}

function cleanContextPatch(
  v: unknown,
  base: { warnAt: number; forceAt: number; action: "ask" | "compact" },
): { warnAt: number; forceAt: number; action: "ask" | "compact" } | undefined {
  if (!isRecord(v)) return undefined
  let warnAt = base.warnAt
  let forceAt = base.forceAt
  let action = base.action
  if (v.warnAt !== undefined) {
    const n = Number(v.warnAt)
    if (!Number.isFinite(n) || n < 0 || n > 1) return undefined
    warnAt = n
  }
  if (v.forceAt !== undefined) {
    const n = Number(v.forceAt)
    if (!Number.isFinite(n) || n < 0 || n > 1) return undefined
    forceAt = n
  }
  if (v.action !== undefined) {
    if (v.action !== "ask" && v.action !== "compact") return undefined
    action = v.action
  }
  if (forceAt < warnAt) forceAt = warnAt
  return { warnAt, forceAt, action }
}

export interface ValidatedPatch {
  permissionsMode?: "sandbox" | "full"
  refineAfterAccept?: boolean
  mirrorTarget?: MirrorTarget
  /** null clears (inherit session model). */
  mirrorModel?: string | null
  orchestratorPersona?: string
  /** Concurrently running subagents (1..5). Total spawned over the task is unlimited. */
  subagentConcurrency?: number
  /** Assesser rework ceiling (0..MAX_FIX_ROUNDS_CAP; 0 = never rework). */
  maxFixRounds?: number
  /** Tools refused before execution. `[]` clears; default blocks `question`. */
  disabledTools?: string[]
  budgetSoft?: BudgetTrack
  budgetHard?: BudgetTrack
  context?: { warnAt: number; forceAt: number; action: "ask" | "compact" }
  rejected: string[]
}

/** Validate a settings.set patch. Unknown/invalid keys land in `rejected`, never throw. */
export function validateSettingsPatch(
  input: unknown,
  baseContext: { warnAt: number; forceAt: number; action: "ask" | "compact" },
): ValidatedPatch {
  const out: ValidatedPatch = { rejected: [] }
  if (!isRecord(input)) {
    out.rejected.push("patch must be an object")
    return out
  }
  if (input.permissionsMode !== undefined) {
    const m = cleanMode(input.permissionsMode)
    if (m) out.permissionsMode = m
    else out.rejected.push("permissionsMode must be sandbox|full")
  }
  if (input.refineAfterAccept !== undefined) {
    const b = cleanBool(input.refineAfterAccept)
    if (b !== undefined) out.refineAfterAccept = b
    else out.rejected.push("refineAfterAccept must be boolean")
  }
  if (input.mirrorTarget !== undefined) {
    const t = cleanTarget(input.mirrorTarget)
    if (t) out.mirrorTarget = t
    else out.rejected.push("mirrorTarget must be persona|prefs|both")
  }
  if (input.mirrorModel !== undefined) {
    const m = cleanModelRef(input.mirrorModel)
    if (m !== undefined) out.mirrorModel = m
    else out.rejected.push("mirrorModel must be \"providerID/modelID\" or empty/null to inherit the session model")
  }
  if (input.orchestratorPersona !== undefined) {
    const p = cleanPersonaText(input.orchestratorPersona)
    if (p !== undefined) out.orchestratorPersona = p
    else out.rejected.push("orchestratorPersona must be a string ≤4000 chars (never truncated)")
  }
  if (input.subagentConcurrency !== undefined) {
    const n = cleanSubagentConcurrency(input.subagentConcurrency)
    if (n !== undefined) out.subagentConcurrency = n
    else out.rejected.push(`subagentConcurrency must be an integer 1..${MAX_SUBAGENT_CONCURRENCY} (running concurrency; total is unlimited)`)
  }
  if (input.maxFixRounds !== undefined) {
    const n = cleanFixRounds(input.maxFixRounds)
    if (n !== undefined) out.maxFixRounds = n
    else out.rejected.push(`maxFixRounds must be an integer 0..${MAX_FIX_ROUNDS_CAP} (0 = never rework)`)
  }
  if (input.disabledTools !== undefined) {
    const list = cleanToolList(input.disabledTools)
    if (list !== undefined) out.disabledTools = list
    else out.rejected.push("disabledTools must be an array of tool names (letters/digits/_.:/- , ≤64 chars each, ≤64 entries)")
  }
  if (input.budgetSoft !== undefined) {
    const t = cleanTrack(input.budgetSoft)
    if (t) out.budgetSoft = t
    else out.rejected.push("budgetSoft must be { limit>0, unit: tokens|usd }")
  }
  if (input.budgetHard !== undefined) {
    const t = cleanTrack(input.budgetHard)
    if (t) out.budgetHard = t
    else out.rejected.push("budgetHard must be { limit>0, unit: tokens|usd }")
  }
  if (input.context !== undefined) {
    const c = cleanContextPatch(input.context, baseContext)
    if (c) out.context = c
    else out.rejected.push("context must be { warnAt 0..1, forceAt 0..1, action ask|compact }")
  }
  return out
}

// ---------------------------------------------------------------- host cumulative usage (authoritative; display + budget)
//
// The host snapshot is stored ONCE in usage.ts (single source of truth for
// both the sidebar and the budget gate). This module no longer keeps a second
// copy — the previous duplicate map was a double-count risk if anyone summed
// it with the incremental counters.

/** Record host-reported cumulative totals (replaces, never adds — no double count). */
export function recordCumulativeUsage(sessionID: string, cost: unknown, tokens: unknown): void {
  recordHostUsage(sessionID || "default", cost, tokens)
}

// ---------------------------------------------------------------- mirror worker (server side)

const mirrorInFlight = new Set<string>()
const mirrorStatusBySession = new Map<string, MirrorStatusSnapshot>()
/** Evidence hash of the last successfully applied run (dedupe: same evidence → skip). */
const mirrorLastAppliedHash = new Map<string, number>()
/** Evidence-only hash of the last applied run (excerpts are cleared on success). */
const mirrorLastEvidenceHash = new Map<string, number>()
const MAX_DIGEST_CHARS = 4000
const MAX_SNIPPET_CHARS = 200

function touchCapped<V>(m: Map<string, V>, key: string, value: V): void {
  if (m.has(key)) m.delete(key)
  m.set(key, value)
  while (m.size > 50) {
    const oldest = m.keys().next().value as string | undefined
    if (oldest === undefined) break
    m.delete(oldest)
  }
}

/** Small content hash for evidence-dedupe (collisions only risk a skipped best-effort run). */
function evidenceHash(s: string): number {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return h
}

function setMirrorStatus(sid: string, state: MirrorStateName, note: string): void {
  touchCapped(mirrorStatusBySession, sid, { state, note: note.slice(0, 300), at: Date.now() })
}

export function mirrorStatusOf(sessionID: string): MirrorStatusSnapshot {
  return mirrorStatusBySession.get(sessionID || "default") ?? { state: "idle", note: "no mirror run yet", at: null }
}

/** True while a mirror run owns this session (callers must skip generate-triggered events). */
export function isMirrorRunning(sessionID: string): boolean {
  return mirrorInFlight.has(sessionID || "default")
}

export interface MirrorSessionHost {
  generate: (input: { sessionID: string; prompt: string }) => Promise<{ text: string }>
  context: (input: { sessionID: string }) => Promise<unknown>
}

function clip(s: string, max: number): string {
  const t = String(s ?? "")
  return t.length > max ? `${t.slice(0, max)}…` : t
}

const SECRET_RE =
  /(sk-[A-Za-z0-9-_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|token\s*[:=]\s*\S+|secret\s*[:=]\s*\S+)/gi

function redact(s: string): string {
  return String(s ?? "").replace(SECRET_RE, "[REDACTED]")
}

/**
 * Real user evidence only: `user.text` + assistant `text` parts.
 * Tool outputs, reasoning, compaction/system/synthetic/shell/skill rows are
 * excluded — tool output must never become preference evidence.
 */
function userEvidence(messages: unknown): string[] {
  const out: string[] = []
  const list = Array.isArray(messages) ? messages : []
  // Only real USER messages are preference evidence. Assistant text is the
  // model's own output (and a subagent's task prompt is not the user's voice),
  // so including it would let engineering logs/replies rewrite the persona.
  for (const m of list.slice(-30)) {
    if (!isRecord(m)) continue
    if (m.type === "user" && typeof m.text === "string" && m.text.trim()) {
      out.push(`user: ${redact(clip(m.text.replace(/\s+/g, " ").trim(), MAX_SNIPPET_CHARS))}`)
    }
  }
  return out
}

function stripFences(s: string): string {
  const t = String(s ?? "").trim()
  if (!t.startsWith("```")) return t
  const first = t.indexOf("\n")
  const last = t.lastIndexOf("```")
  if (first < 0 || last <= first) return t
  return t.slice(first + 1, last).trim()
}

export interface MirrorRunOptions {
  hard: BudgetTrack
  mirrorTarget: MirrorTarget
}

export interface MirrorRunResult {
  ok: boolean
  state: MirrorStateName
  note: string
}

/**
 * Server-side mirror: singleflight generate (same session, no inbox/agent
 * loop) → parse → applyMirrorResult(parentSID) → clear buffer only on success.
 * Failures never write and never clear. Resolves, never rejects.
 */
export async function runMirrorNow(
  host: MirrorSessionHost,
  opts: MirrorRunOptions,
  sessionID: string,
): Promise<MirrorRunResult> {
  const sid = sessionID || "default"
  if (mirrorInFlight.has(sid)) return { ok: false, state: "running", note: "mirror already running for this session" }
  // Hard budget gate first: a spent session must not spend more on mirroring.
  try {
    if (checkHard(opts.hard, sid).exceeded) {
      setMirrorStatus(sid, "skipped", "hard budget exceeded — mirror refused")
      return { ok: false, state: "skipped", note: "hard budget exceeded — mirror refused" }
    }
  } catch {
    /* usage read failed; continue best-effort */
  }
  mirrorInFlight.add(sid)
  setMirrorStatus(sid, "running", "summarizing")
  try {
    // Excerpt shaping reuses the mirror lane (caps/truncation in one place);
    // redaction is applied on top since the lane must never leak secrets.
    const task = buildMirrorTask(pendingDistill(sid, getPersona()), opts.mirrorTarget)
    const excerptLines = task.excerpts
      .filter((s): s is string => typeof s === "string" && !!s.trim())
      .map((s) => `excerpt: ${redact(clip(s.replace(/\s+/g, " ").trim(), MAX_SNIPPET_CHARS))}`)
    let evidence: string[] = []
    try {
      const messages = await host.context({ sessionID: sid })
      evidence = userEvidence(messages)
    } catch {
      evidence = []
    }
    const lines: string[] = []
    let budget = MAX_DIGEST_CHARS
    for (const line of [...evidence, ...excerptLines]) {
      if (budget <= 0) break
      const take = line.slice(0, budget)
      lines.push(take)
      budget -= take.length + 1
    }
    if (lines.length === 0) {
      setMirrorStatus(sid, "skipped", "no user evidence or excerpts — nothing to distill")
      return { ok: false, state: "skipped", note: "no user evidence or excerpts — nothing to distill" }
    }
    // Dedupe: identical evidence to the last successfully applied run → skip.
    // (A failed/skipped run keeps its buffer, so a retry with the same
    // evidence is NOT skipped — only post-success repeats are.)
    const digest = lines.join("\n").slice(0, MAX_DIGEST_CHARS)
    const evidenceDigest = evidence.join("\n").slice(0, MAX_DIGEST_CHARS)
    const fullHash = evidenceHash(digest)
    const evidenceOnlyHash = evidenceHash(evidenceDigest)
    // Dedupe against the last successfully applied run:
    // - same full digest (evidence + re-delivered excerpts) → skip;
    // - excerpts were cleared on success, so a bare repeat has no excerpt lines:
    //   same evidence-only digest → skip too (no new information).
    // New excerpts with the same evidence change the full digest, so they run.
    if (
      fullHash === mirrorLastAppliedHash.get(sid) ||
      (excerptLines.length === 0 && evidenceDigest.length > 0 && evidenceOnlyHash === mirrorLastEvidenceHash.get(sid))
    ) {
      setMirrorStatus(sid, "skipped", "no new evidence since last applied summary")
      return { ok: false, state: "skipped", note: "no new evidence since last applied summary" }
    }
    const prompt =
      `You are nightmare-mirror, a profile-distillation helper. ` +
      `Below are short excerpt digests (user message texts, assistant reply texts, and buffered excerpts — ` +
      `≤${MAX_SNIPPET_CHARS} chars each, NOT full transcripts; tool outputs excluded by construction).\n` +
      `Target: ${opts.mirrorTarget}. Caps: persona ≤10000 chars; prefs values ≤2000 chars each, merged total ≤15000 chars.\n` +
      `Reply with ONLY a single JSON object, no prose, no fences: {"persona"?: string, "prefs"?: Record<string,string>}. ` +
      `Omit keys you cannot improve from this evidence. Over-limit output is refused — compress, never truncate.\n` +
      `Evidence:\n${digest}`
    const { text } = await host.generate({ sessionID: sid, prompt })
    let parsed: unknown = null
    try {
      parsed = JSON.parse(stripFences(text))
    } catch {
      parsed = null
    }
    if (!isRecord(parsed) || (parsed.persona === undefined && parsed.prefs === undefined)) {
      setMirrorStatus(sid, "failed", "generate reply was not a usable JSON object — nothing written, buffer kept")
      return { ok: false, state: "failed", note: "generate reply was not a usable JSON object — nothing written, buffer kept" }
    }
    // Direct write to the PARENT session (fixes the v1 wrong-session bug where a
    // child session applied the summary to itself).
    applyMirrorResult(sid, {
      ...(typeof parsed.persona === "string" ? { persona: parsed.persona } : {}),
      ...(isRecord(parsed.prefs) ? { prefs: parsed.prefs as Record<string, string> } : {}),
    })
    // Clear the excerpt buffer only after the write succeeded, and record the
    // evidence hash so an identical redelivery is skipped (dedupe).
    try {
      clearExcerpts(sid)
    } catch {
      /* buffer clear best-effort; the apply already succeeded */
    }
    touchCapped(mirrorLastAppliedHash, sid, fullHash)
    touchCapped(mirrorLastEvidenceHash, sid, evidenceOnlyHash)
    setMirrorStatus(sid, "ok", "summary applied to parent session")
    return { ok: true, state: "ok", note: "summary applied to parent session" }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setMirrorStatus(sid, "failed", `mirror failed — nothing written, buffer kept: ${clip(msg, 160)}`)
    return { ok: false, state: "failed", note: `mirror failed — nothing written, buffer kept: ${clip(msg, 160)}` }
  } finally {
    mirrorInFlight.delete(sid)
  }
}

// ---------------------------------------------------------------- snapshot builders (pure; all inputs injected)

export interface StatusInputs {
  sessionID: string
  soft: BudgetTrack
  hard: BudgetTrack
  warnAt: number
  forceAt: number
  action: "ask" | "compact"
  /** Per-session plugin switch (default false). */
  disabled?: boolean
  /** Per-model usage rows (already aggregated by usage.aggregateModelUsage). */
  models?: ModelUsageLine[]
  modelsSource?: "host" | "none"
  modelsAt?: number | null
}

export function buildStatusSnapshot(inp: StatusInputs): StatusSnapshot {
  const sid = inp.sessionID || "default"
  const compacts = getCompactCount(sid)
  const auth = getAuthoritativeUsage(sid)
  const host = getHostUsage(sid)
  const subtreeRaw = getSubtreeUsage(sid)
  const subtreeBase = getSubtreeBaseline(sid)
  // Net of the last /budget-refresh, so the field agrees with `usage`.
  const subtree = {
    tokens: Math.max(0, subtreeRaw.tokens - subtreeBase.tokens),
    usd: Math.max(0, subtreeRaw.usd - subtreeBase.usd),
  }
  const soft = checkSoft(inp.soft, sid)
  const hard = checkHard(inp.hard, sid)
  const clock = remaining(sid)
  let todo: TodoSnapshot | null = null
  try {
    const items = defaultTodoStore.list(sid)
    const done = items.filter((i) => i.status === "done" || i.status === "skipped").length
    todo = { total: items.length, done, cleared: defaultTodoStore.isCleared(sid) }
  } catch {
    todo = null
  }
  return {
    sessionID: sid,
    usage: {
      tokens: auth.tokens,
      usd: auth.usd,
      compacts,
      source: auth.source,
      known: auth.known,
    },
    cumulative: host
      ? { cost: host.cost, tokens: host.tokens, total: totalTokenBuckets(host.tokens) }
      : null,
    subtree: { tokens: subtree.tokens, usd: subtree.usd },
    budget: {
      soft: {
        limit: soft.limit,
        unit: soft.unit,
        used: soft.used,
        exceeded: soft.exceeded,
        source: soft.source,
        known: soft.known,
      },
      hard: {
        limit: hard.limit,
        unit: hard.unit,
        used: hard.used,
        exceeded: hard.exceeded,
        source: hard.source,
        known: hard.known,
      },
    },
    context: { warnAt: inp.warnAt, forceAt: inp.forceAt, action: inp.action },
    clock: {
      exists: clock.exists,
      deadlineAt: clock.deadlineAt,
      remainingMs: clock.remainingMs,
      overdue: clock.overdue,
      human: clock.human,
    },
    mirror: mirrorStatusOf(sid),
    todo,
    disabled: inp.disabled === true,
    models: Array.isArray(inp.models) ? inp.models : [],
    modelsSource: inp.modelsSource === "host" ? "host" : "none",
    modelsAt: typeof inp.modelsAt === "number" && Number.isFinite(inp.modelsAt) ? inp.modelsAt : null,
  }
}

/** Clock RPC helpers: same confirm-guarded semantics as the server tools. */
export function clockSet(input: unknown): { ok: boolean; result?: unknown; error?: string } {
  try {
    if (!isRecord(input)) return { ok: false, error: "clock.set needs an object" }
    const sid = typeof input.sessionID === "string" && input.sessionID ? input.sessionID : "default"
    return { ok: true, result: setDeadline(sid, input as SetDeadlineInput) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function clockClear(input: unknown): { ok: boolean; result?: unknown; error?: string } {
  try {
    const sid = isRecord(input) && typeof input.sessionID === "string" && input.sessionID ? input.sessionID : "default"
    return { ok: true, result: clearDeadline(sid) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
