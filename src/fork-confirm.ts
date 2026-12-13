// src/fork-confirm.ts — "fork only after the user said yes" state machine.
//
// A new root session used to fork silently on `session.created`. The public
// default is now "ask first": the plugin creates one boolean host form and only
// builds the run ledger after the reply says `fork: true`. Everything here is
// plain data plus injected ports (form.create / begin), no timers, no IO of its
// own, so the behaviour is testable without a host.
//
// Fail-closed: when the host has no form API (or create fails) we do NOT fall
// back to a silent fork. The session is marked "prompted" and takeAutoRunPrompt
// hands the model an in-band instruction to ask the user explicitly.

/** Form title shown to the user. */
export const FORK_CONFIRM_FORM_TITLE = "Nightmare: 是否为本会话 fork？";
/** Answer key; only `answer.fork === true` counts as consent. */
export const FORK_CONFIRM_FIELD_KEY = "fork";
export const FORK_CONFIRM_FIELD_TITLE = "为本会话 fork（备份 todo / 用量快照）";
export const FORK_CONFIRM_FIELD_DESCRIPTION =
  "同意后才会建 run 台账并注入接收提示；拒绝或不回答则不 fork。";
/** Max pending form mappings / fallback marks kept in memory (LRU, no timers). */
export const MAX_PENDING_FORK_FORMS = 50;

/**
 * In-band instruction used when the host cannot render a form. The model must
 * obtain explicit user consent in conversation before forking; the manual tools
 * (`nightmare_run start`, `nightmare_todo_fork`) stay gated on `confirm: true`.
 */
export const FORK_CONFIRM_FALLBACK_PROMPT = [
  "nightmare: 本会话尚未 fork（宿主没有可用的表单 API，无法弹出确认框）。",
  "不要自行 fork。先向用户确认：“是否为本会话 fork（备份 todo/用量快照）？”",
  "只有用户明确同意后，才调用 nightmare_run start（或 nightmare_todo_fork）并传 confirm: true。",
  "用户拒绝或未明确同意时不 fork；用户不再需要流程时按普通对话继续。",
].join("\n");

const OFF_WORDS = new Set(["0", "false", "no", "off"]);

/** True when an env value explicitly disables a default-on boolean. */
export function isForkConfirmOff(raw: unknown): boolean {
  return typeof raw === "string" && OFF_WORDS.has(raw.trim().toLowerCase());
}

/**
 * Resolve `forkConfirm`.
 * Precedence mirrors the other config keys: env (when non-empty) > config file
 * value > default true. Only an explicit `false` turns the file value off;
 * junk (string/number/null) falls back to true so the safe path wins.
 */
export function resolveForkConfirm(fileValue: unknown, envValue?: string): boolean {
  let on = fileValue !== false;
  if (typeof envValue === "string" && envValue.trim() !== "") on = !isForkConfirmOff(envValue);
  return on;
}

// ---------------------------------------------------------------- tracker

/**
 * Pending confirm state for the process (in-memory only, like runBySession).
 * - forms: formID → sessionID, insertion-ordered LRU capped at 50.
 * - fallback: sessions told to ask in-band (no form available).
 */
export interface ForkConfirmTracker {
  readonly forms: Map<string, string>;
  readonly fallback: Set<string>;
}

export function createForkConfirmTracker(): ForkConfirmTracker {
  return { forms: new Map<string, string>(), fallback: new Set<string>() };
}

function trimOldestMap<K, V>(m: Map<K, V>, cap: number): void {
  while (m.size > cap) {
    const oldest = m.keys().next().value;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
}

function trimOldestSet(m: Set<string>, cap: number): void {
  while (m.size > cap) {
    const oldest = m.values().next().value;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
}

export function rememberForkForm(t: ForkConfirmTracker, formID: string, sessionID: string): void {
  if (!formID || !sessionID) return;
  t.forms.delete(formID);
  t.forms.set(formID, sessionID);
  trimOldestMap(t.forms, MAX_PENDING_FORK_FORMS);
}

/** Pending form IDs for one session (wiring uses them to cancel on reset). */
export function pendingForkForms(t: ForkConfirmTracker, sessionID: string): string[] {
  const sid = sessionID || "default";
  const out: string[] = [];
  for (const [formID, owner] of t.forms) if (owner === sid) out.push(formID);
  return out;
}

/** Remove and return the mapped session (null when unknown). */
export function takeForkForm(t: ForkConfirmTracker, formID: string): string | null {
  const sid = t.forms.get(formID);
  if (sid === undefined) return null;
  t.forms.delete(formID);
  return sid;
}

export function forgetForkForms(t: ForkConfirmTracker, sessionID: string): string[] {
  const ids = pendingForkForms(t, sessionID);
  for (const id of ids) t.forms.delete(id);
  return ids;
}

export function markForkConfirmFallback(t: ForkConfirmTracker, sessionID: string): void {
  const sid = sessionID || "default";
  t.fallback.delete(sid);
  t.fallback.add(sid);
  trimOldestSet(t.fallback, MAX_PENDING_FORK_FORMS);
}

export function hasForkConfirmFallback(t: ForkConfirmTracker, sessionID: string): boolean {
  return t.fallback.has(sessionID || "default");
}

/** Consume the one-shot fallback mark (true = caller should inject the prompt). */
export function takeForkConfirmFallback(t: ForkConfirmTracker, sessionID: string): boolean {
  return t.fallback.delete(sessionID || "default");
}

/** Drop all per-session confirm state; returns the form IDs to cancel host-side. */
export function forgetForkConfirm(
  t: ForkConfirmTracker,
  sessionID: string,
): { formIDs: string[]; fallback: boolean } {
  const sid = sessionID || "default";
  const formIDs = forgetForkForms(t, sid);
  const fallback = t.fallback.delete(sid);
  return { formIDs, fallback };
}

// ---------------------------------------------------------------- form spec

export interface ForkConfirmField {
  key: string;
  type: "boolean";
  title: string;
  description: string;
  required: boolean;
  default: boolean;
}

export interface ForkConfirmFormSpec {
  title: string;
  fields: ForkConfirmField[];
}

/** Fresh spec per call (the host may keep/mutate the object it receives). */
export function forkConfirmFormSpec(): ForkConfirmFormSpec {
  return {
    title: FORK_CONFIRM_FORM_TITLE,
    fields: [
      {
        key: FORK_CONFIRM_FIELD_KEY,
        type: "boolean",
        title: FORK_CONFIRM_FIELD_TITLE,
        description: FORK_CONFIRM_FIELD_DESCRIPTION,
        required: true,
        default: true,
      },
    ],
  };
}

/**
 * Deterministic form ID for one session.
 *
 * The host may load the plugin more than once (per request/scope), and every
 * instance sees the same `session.created` event. A random host-generated ID
 * let each instance create its own dialog (five duplicates in a live test).
 * A stable ID makes the host itself the lock: the first `form.create` wins and
 * the rest get a 409 "already exists", which the caller treats as
 * "already asking" instead of retrying or falling back.
 */
export function forkConfirmFormID(sessionID: string): string {
  const raw = String(sessionID || "default").replace(/[^A-Za-z0-9]/g, "").slice(0, 40) || "default";
  return `frm_fork_${raw}`;
}

/** True when the host refused a duplicate form ID (409 / ConflictError). */
export function isFormAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { _tag?: unknown; status?: unknown; message?: unknown; name?: unknown };
  if (typeof e.status === "number" && e.status === 409) return true;
  if (typeof e._tag === "string" && /conflict/i.test(e._tag)) return true;
  if (typeof e.name === "string" && /conflict/i.test(e.name)) return true;
  return typeof e.message === "string" && /already exists/i.test(e.message);
}

/** Strict consent read: only a boolean `true` under the `fork` key counts. */
export function forkAnswerIsYes(answer: unknown): boolean {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return false;
  return (answer as Record<string, unknown>)[FORK_CONFIRM_FIELD_KEY] === true;
}

// ---------------------------------------------------------------- replies

export type ForkConfirmReplyStatus = "fork" | "declined" | "unknown";

export interface ForkConfirmReplyOutcome {
  status: ForkConfirmReplyStatus;
  /** The session the form belonged to (only when status !== "unknown"). */
  sessionID?: string;
}

/**
 * Resolve a `form.replied` event. The form ID must still be pending and the
 * event's sessionID must match the recorded owner; anything else is "unknown"
 * (fail-closed, no fork). The mapping is always consumed.
 */
export function applyForkConfirmReply(
  t: ForkConfirmTracker,
  formID: string,
  sessionID: string,
  answer: unknown,
): ForkConfirmReplyOutcome {
  const owner = takeForkForm(t, formID);
  if (!owner || !sessionID || owner !== sessionID) return { status: "unknown" };
  // One confirmation per session: drop any sibling mappings (e.g. a second
  // instance that used the same deterministic id, or legacy duplicates).
  forgetForkForms(t, owner);
  return forkAnswerIsYes(answer) ? { status: "fork", sessionID: owner } : { status: "declined", sessionID: owner };
}

/** Resolve a `form.cancelled` event: drop the mapping, never fork. */
export function applyForkConfirmCancel(
  t: ForkConfirmTracker,
  formID: string,
  sessionID: string,
): ForkConfirmReplyOutcome {
  const owner = takeForkForm(t, formID);
  if (!owner || !sessionID || owner !== sessionID) return { status: "unknown" };
  forgetForkForms(t, owner);
  return { status: "declined", sessionID: owner };
}

// ---------------------------------------------------------------- decisions

export type ForkConfirmOutcome = "forked" | "awaiting-confirmation" | "prompted" | "skipped";

/** Minimal host form port (only `create` is needed to ask). */
export interface ForkConfirmFormPort {
  create(input: {
    /** Deterministic per session: the host rejects the second instance's duplicate. */
    id: string;
    sessionID: string;
    title: string;
    fields: ForkConfirmField[];
  }): Promise<{ id?: unknown } | null | undefined>;
}

export interface ForkConfirmRequest {
  sessionID: string;
  /** true = ask first (default); false = legacy silent fork. */
  forkConfirm: boolean;
  autoRun: boolean;
  disabled: boolean;
  /** A run ledger already exists for the session (never fork twice). */
  hasRun: boolean;
  tracker: ForkConfirmTracker;
  form: ForkConfirmFormPort | null;
  /** Create the run ledger now (already authorised). Must not throw. */
  begin: () => boolean;
}

/**
 * session.created entry point.
 * - autoRun off / session disabled / run exists → "skipped".
 * - forkConfirm off → fork immediately ("forked").
 * - a form is already pending → "awaiting-confirmation" (idempotent).
 * - form missing or create fails → "prompted" (in-band ask, never a silent fork).
 * - otherwise → create the boolean form ("awaiting-confirmation").
 */
export async function requestForkConfirmation(req: ForkConfirmRequest): Promise<ForkConfirmOutcome> {
  const sid = req.sessionID || "default";
  if (!req.autoRun || req.disabled || req.hasRun) return "skipped";
  if (!req.forkConfirm) {
    try {
      return req.begin() ? "forked" : "skipped";
    } catch {
      return "skipped";
    }
  }
  const formID = forkConfirmFormID(sid);
  if (pendingForkForms(req.tracker, sid).length > 0 || req.tracker.forms.has(formID)) {
    return "awaiting-confirmation";
  }
  if (hasForkConfirmFallback(req.tracker, sid)) return "prompted";
  if (!req.form || typeof req.form.create !== "function") {
    markForkConfirmFallback(req.tracker, sid);
    return "prompted";
  }
  // Reserve before yielding: events (including reply/reset) can arrive while
  // the create RPC is still in flight. Never recreate a consumed reservation.
  rememberForkForm(req.tracker, formID, sid);
  try {
    const spec = forkConfirmFormSpec();
    // The host honours the explicit ID (the contract accepts `id`), so the
    // deterministic name is also the reply key every instance can resolve.
    await req.form.create({ id: formID, sessionID: sid, ...spec });
    return req.tracker.forms.get(formID) === sid ? "awaiting-confirmation" : "skipped";
  } catch (err) {
    if (req.tracker.forms.get(formID) !== sid) return "skipped";
    // The host is the cross-instance lock: a duplicate ID means another
    // instance already asked. Wait for the shared reply, never fall back.
    if (isFormAlreadyExistsError(err)) {
      return "awaiting-confirmation";
    }
    takeForkForm(req.tracker, formID);
    markForkConfirmFallback(req.tracker, sid);
    return "prompted";
  }
}

/**
 * Hard gate for the manual fork paths (`nightmare_run start`,
 * `nightmare_todo_fork`). Refuses with an actionable message instead of
 * forking on the model's own initiative.
 */
export function requireForkConfirm(forkConfirm: boolean, confirm: unknown, what: string): void {
  if (!forkConfirm) return;
  if (confirm === true) return;
  throw new Error(
    `${what}: fork 需要用户确认（forkConfirm 默认开启）—— 先向用户确认是否为本会话 fork，` +
      "用户明确同意后再传 confirm: true 重试；未确认前不 fork（fail-closed）。",
  );
}
