import { shouldTriggerAssess } from "../agents/assesser.js"
import type { AssesserConfig, AssesserVerdict } from "../agents/assesser.js"
import { buildAcceptPrompt, forkSession, openRun, restoreFork } from "../agents/pipeline.js"
import type { RestorePlan, RunRecord, RunTodoState, SessionFork } from "../agents/pipeline.js"
import { FORK_CONFIRM_FALLBACK_PROMPT, createForkConfirmTracker, forgetForkConfirm, takeForkConfirmFallback } from "../fork-confirm.js"
import { asLegacyTodoStore, defaultTodoStore } from "../todo.js"
import { getAuthoritativeUsage, getCompactCount } from "../usage.js"
import type { NightmareConfig } from "./config.js"
import { isSessionDisabled } from "./settings.js"
import type { TodoSnapshot as TodoForkSnapshot } from "../todo.js"

export interface TodoItem { id: string; title: string; done: boolean }
export interface TodoStore {
  list(sessionID?: string): Promise<TodoItem[]>
  add(title: string, sessionID?: string): Promise<TodoItem>
  update(id: string, patch: Partial<TodoItem>, sessionID?: string): Promise<TodoItem>
}
/** Session-bridged legacy store: every call binds its own sessionID. */
export const todoStore: TodoStore = {
  async list(sessionID = "default"): Promise<TodoItem[]> {
    return asLegacyTodoStore(sessionID, defaultTodoStore).list()
  },
  async add(title: string, sessionID = "default"): Promise<TodoItem> {
    return asLegacyTodoStore(sessionID, defaultTodoStore).add(title)
  },
  async update(id: string, patch: Partial<TodoItem>, sessionID = "default"): Promise<TodoItem> {
    return asLegacyTodoStore(sessionID, defaultTodoStore).update(id, patch)
  },
}

// Fix-round + fork memory (in-memory only, ≤50 sessions LRU, no persistence).
export const fixRoundsBySession = new Map<string, number>()
export const forkBySession = new Map<string, { pipe: SessionFork; todo: TodoForkSnapshot | null }>()
// /run_nightmare 台账（in-memory only，≤50 sessions LRU，与 forkBySession 同模式，由
// nightmare_run 各 op 返回的 run 回写；旧结论随 todo revision 失效：新 list/close
// 删记录，终态 run 在 revision 漂移后于 todo_status 分流处丢弃）。
export const runBySession = new Map<string, RunRecord>()
/**
 * Sessions whose user explicitly agreed to fork (form yes / manual confirm:true).
 * Implicit forks (`nightmare_todo_create`'s pre-create snapshot) only run for
 * these; a subagent or an unconfirmed session gets no silent snapshot.
 */
export const forkConfirmedSessions = new Map<string, true>()

export function touchCappedMap<V>(m: Map<string, V>, key: string, value: V): void {
  if (m.has(key)) m.delete(key)
  m.set(key, value)
  while (m.size > 50) {
    const oldest = m.keys().next().value as string | undefined
    if (oldest === undefined) break
    m.delete(oldest)
  }
}

export function getFixRounds(sessionID: string): number {
  return fixRoundsBySession.get(sessionID) ?? 0
}

// ---- auto mode: one run ledger per new root session ----------------------
// session.created → requestAutoRunFork (ask first when forkConfirm is on);
// form.replied(fork:true) → beginAutoRun; first user prompt → takeAutoRunPrompt
// (inject once). Child sessions (parentID) are never auto-started.
const autoRunPending = new Set<string>()
/** Pending fork-confirmation forms/fallback marks (in-memory, ≤50 each). */
export const forkConfirmTracker = createForkConfirmTracker()

/** Add `sid` to the pending-intake ring (dedupe + ≤50 FIFO). Local, no timers. */
function addAutoRunPending(sid: string): void {
  autoRunPending.delete(sid)
  autoRunPending.add(sid)
  while (autoRunPending.size > 50) {
    const oldest = autoRunPending.values().next().value as string | undefined
    if (oldest === undefined) break
    autoRunPending.delete(oldest)
  }
}

/** Real todo state for accept/compare/stale — the single source of truth. */
export function runTodoStateOf(sessionID: string): RunTodoState | null {
  const sid = sessionID || "default"
  const l = defaultTodoStore.getList(sid)
  if (!l) return null
  return {
    objective: l.objective,
    total: l.items.length,
    pending: l.items.filter((i) => i.status !== "done" && i.status !== "skipped").length,
    cleared: defaultTodoStore.isCleared(sid),
    closed: l.closed,
    revision: l.revision,
  }
}

/**
 * Create the auto run ledger for a new root session (idempotent, never throws).
 * `beginAutoRun` is the "already authorised" primitive: callers must have user
 * consent first when `forkConfirm` is on (the session.created path asks via a
 * form; the manual tools gate on `confirm: true`).
 */
export function beginAutoRun(cfg: NightmareConfig, sessionID: string): boolean {
  const sid = sessionID || "default"
  if (!cfg.autoRun || isSessionDisabled(sid)) return false
  if (runBySession.has(sid)) return false
  try {
    touchCappedMap(runBySession, sid, openRun(sid, forkTodoSession(cfg, sid)))
    // A created run supersedes any earlier "ask the user in-band" mark: without
    // this, a stale instruction would be injected after the user already agreed.
    takeForkConfirmFallback(forkConfirmTracker, sid)
    addAutoRunPending(sid)
    return true
  } catch {
    return false
  }
}

/**
 * Consume the one-time accept prompt for a session (null = nothing to inject).
 * A session that could not be asked through a host form gets the in-band
 * "ask the user before forking" instruction instead.
 */
export function takeAutoRunPrompt(sessionID: string): string | null {
  const sid = sessionID || "default"
  if (isSessionDisabled(sid)) {
    autoRunPending.delete(sid)
    takeForkConfirmFallback(forkConfirmTracker, sid)
    return null
  }
  if (autoRunPending.delete(sid)) {
    const run = runBySession.get(sid)
    if (run?.stage === "forked") {
      try {
        return buildAcceptPrompt(run.runID)
      } catch {
        return null
      }
    }
  }
  if (takeForkConfirmFallback(forkConfirmTracker, sid)) return FORK_CONFIRM_FALLBACK_PROMPT
  return null
}

/**
 * Re-arm the one-shot accept prompt for a run that is still `forked`.
 * The intake is delivered through the "context" hook and consumed on the first
 * request of a turn — so a greeting as the first message would burn it before a
 * real requirement arrives. Re-arming on every NEW user prompt while the run is
 * still `forked` keeps the guidance available until `accept` moves the run to
 * `working` (then it is a no-op). If a restart cleared the ledger there is no
 * run, so nothing is re-armed and no stale runID is injected.
 */
export function rearmAutoRunPrompt(sessionID: string): void {
  const sid = sessionID || "default"
  if (isSessionDisabled(sid)) return
  const run = runBySession.get(sid)
  if (!run || run.stage !== "forked") return
  addAutoRunPending(sid)
}

/**
 * Drop the session's run ledger, pending injection, and any pending confirm
 * form/fallback mark. Returns the dropped form IDs so the caller can cancel the
 * host-side form (best-effort; the wiring in buildNightmare does that).
 */
export function clearAutoRun(sessionID: string): string[] {
  const sid = sessionID || "default"
  autoRunPending.delete(sid)
  runBySession.delete(sid)
  forkConfirmedSessions.delete(sid)
  return forgetForkConfirm(forkConfirmTracker, sid).formIDs
}

export interface ClearedAssessResult {
  triggered: boolean
  verdict: AssesserVerdict | null
  /** fix verdicts are only recorded ("fix-recorded"), never executed here. "needs-assess" = cleared but awaiting human nightmare_assess (never auto-pass). */
  decision: "done" | "polish" | "fix-recorded" | "stopped" | "needs-assess"
  fixRoundsUsed: number
  reason: string
}

/**
 * setStatus cleared the list → shouldTriggerAssess → record a PENDING
 * acceptance conclusion. The auto-trigger carries no external findings
 * (findings: []), so it MUST NOT judge "验收通过": a pass verdict here would
 * be dishonest. Instead this returns decision "needs-assess" with verdict
 * null and an explicit prompt to call nightmare_assess manually. Nothing is
 * auto-dispatched here — no fixer agent is spawned by this layer, and the
 * conclusion states that plainly. Never throws for the assess outcome
 * itself (hard-budget kill stays enforced by the before-gate).
 *
 * Budget note: fix/refine sufficiency looks at the HARD track only
 * (isHardBudgetOk); a soft-exceeded reference state never blocks rework.
 */
export function autoAssessIfCleared(
  cfg: NightmareConfig,
  assesserCfg: AssesserConfig,
  sessionID: string,
): ClearedAssessResult {
  const sid = sessionID || "default"
  const pending = defaultTodoStore.list(sid).filter((i) => i.status !== "done" && i.status !== "skipped").length
  if (!defaultTodoStore.isCleared(sid) || !shouldTriggerAssess(pending)) {
    return { triggered: false, verdict: null, decision: "done", fixRoundsUsed: getFixRounds(sid), reason: "todo not cleared — assess not triggered." }
  }
  void cfg
  void assesserCfg
  return {
    triggered: true,
    verdict: null,
    decision: "needs-assess",
    fixRoundsUsed: getFixRounds(sid),
    reason:
      `todo cleared at revision ${defaultTodoStore.revision(sid)} — auto check recorded as PENDING acceptance only ` +
      `(no findings were collected here, so this is NOT an acceptance pass). ` +
      `Call nightmare_assess with findings for a real verdict; no fixer was auto-dispatched.`,
  }
}

/** 工作前 fork：usage + todo + 配置快照进内存（覆盖同 session 旧 fork）。 */
export function forkTodoSession(cfg: NightmareConfig, sessionID: string, snapshot?: TodoForkSnapshot | null): SessionFork {
  const sid = sessionID || "default"
  const todo = snapshot === undefined ? defaultTodoStore.snapshot(sid) : snapshot
  const todos = (todo?.items ?? []).map((i) => ({ id: i.id, title: i.title, done: i.status === "done" }))
  // Snapshot the authoritative usage (host cumulative when known), never the
  // estimate-only counter pair, so the fork record agrees with the budget row.
  const auth = getAuthoritativeUsage(sid)
  const pipe = forkSession(
    sid,
    { tokens: auth.tokens, usd: auth.usd, compacts: getCompactCount(sid) },
    todos,
    JSON.stringify(cfg),
  )
  touchCappedMap(forkBySession, sid, { pipe, todo })
  return pipe
}

/** 回滚：恢复 todo；usage 计数只增不减，config 快照仅记录、从不写回（见 note）。 */
export function rollbackTodoSession(sessionID: string): { restored: boolean; plan: RestorePlan | null; note: string } {
  const sid = sessionID || "default"
  const rec = forkBySession.get(sid)
  if (!rec) return { restored: false, plan: null, note: `nightmare todo rollback: no fork for session "${sid}" — nothing to restore.` }
  if (rec.todo || defaultTodoStore.getList(sid)) {
    runBySession.delete(sid)
    autoRunPending.delete(sid)
    fixRoundsBySession.delete(sid)
  }
  if (rec.todo) {
    defaultTodoStore.restore(rec.todo)
    return {
      restored: true,
      plan: restoreFork(rec.pipe),
      note: `nightmare todo rollback: session "${sid}" todo restored from fork (${rec.pipe.takenAt}); config/usage NOT restored (usage counters only move forward, config snapshot is record-only).`,
    }
  }
  // The fork was taken when the session had NO list (e.g. the snapshot
  // nightmare_todo_create takes right before it builds the list). Honouring it
  // means dropping the list that was created afterwards, instead of silently
  // keeping it and claiming there was nothing to restore.
  const dropped = defaultTodoStore.delete(sid)
  return {
    restored: dropped,
    plan: restoreFork(rec.pipe),
    note: dropped
      ? `nightmare todo rollback: session "${sid}" had no todo list at fork (${rec.pipe.takenAt}) — the list created after it was removed; config/usage never restored (record-only).`
      : `nightmare todo rollback: session "${sid}" had no todo list at fork — nothing to restore; config/usage never restored (record-only).`,
  }
}
