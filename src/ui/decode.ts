import type { CumulativeUsageSnapshot, SettingsSnapshot, StatusSnapshot } from "../settings-rpc.js"
import type {
  PermissionMode,
  BudgetUnit,
  ContextAction,
  MirrorTarget,
  ModelUsage,
  ForkTreeNode,
  ForkView,
  QuotaProviderView,
  QuotaStateView,
  QuotaLiveView,
  Limit,
  SettingsSetReply,
} from "./types.js"
import { isRecord, clip } from "./format.js"

function finite(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

function finiteNonNegative(v: unknown): number | null {
  const n = finite(v)
  return n !== null && n >= 0 ? n : null
}

// ---------------------------------------------------------------- RPC envelope parsing (validated, never invented)

export function rpcFailure(raw: Record<string, unknown>): string {
  if (typeof raw.error === "string" && raw.error) return clip(raw.error, 120)
  if (typeof raw.message === "string" && raw.message) return clip(raw.message, 120)
  return "RPC rejected the request"
}

export function parseLimit(v: unknown): Limit | null {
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

export function parseSettingsReply(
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

export function parseSettingsSetReply(raw: unknown): SettingsSetReply {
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

export function parseCumulative(raw: unknown): CumulativeUsageSnapshot | null {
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

export function parseStatusReply(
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

export function parseForkReply(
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
export function parseQuotaState(raw: unknown): QuotaStateView | null {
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
export function parseLiveQuota(raw: unknown): QuotaLiveView[] {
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
