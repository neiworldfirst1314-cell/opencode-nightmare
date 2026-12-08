// src/preferences.ts — user taste & work-preference memory + excerpt collector.
//
// Pure in-memory data layer: no timers, no IO, no model calls, zero runtime deps.
// Wiring into index.ts tools is done by the Orchestrator (see docs/PROFILE.md).
//
// Memory model:
//   - prefs: one global Record<string,string> + per-session overlay Records.
//     Reads merge (session keys win); writes target one scope only.
//   - excerpts: per-session ring buffer (max 20 entries, each <= 500 chars)
//     feeding pendingDistill() -> model summarizes -> mergePrefs() writes back.
// All session maps are capped at 50 sessions with LRU refresh on access.
// Process restart clears everything (in-memory only, no persistence).

/** Storage cap: merged prefs serialized size must not exceed this (chars). */
export const MAX_PREFS_CHARS = 15_000;

/** Excerpt collector caps. */
export const MAX_EXCERPTS_PER_SESSION = 20;
export const MAX_EXCERPT_CHARS = 500;

/** Max sessions held per map (LRU-evicted). */
const MAX_SESSIONS = 50;

/** Hint returned when a write is refused for exceeding the cap. */
export const PREFS_DISTILL_HINT =
  "preferences: merged text exceeds 15k chars — refused. Call nightmare_profile_distill first (model summarizes excerpts + current prefs), then merge again.";

const globalPrefs: Record<string, string> = {};
const overlayBySession = new Map<string, Record<string, string>>();
const excerptsBySession = new Map<string, string[]>();

function mustSession(sessionID: string): string {
  const s = (sessionID ?? "").trim();
  if (!s) throw new Error("preferences: sessionID is required.");
  return s;
}

function mustKey(key: string): string {
  const k = (key ?? "").trim();
  if (!k) throw new Error("preferences: key must not be empty.");
  if (k.length > 200) throw new Error("preferences: key exceeds 200 chars.");
  return k;
}

function touch<K, V>(m: Map<K, V>, key: K): V | undefined {
  const v = m.get(key);
  if (v !== undefined) {
    m.delete(key);
    m.set(key, v);
  }
  return v;
}

function evictIfNeeded(m: Map<string, unknown>): void {
  while (m.size > MAX_SESSIONS) {
    const oldest = m.keys().next();
    if (oldest.done) break;
    m.delete(oldest.value);
  }
}

/** Serialized size of one prefs record (key + value chars). */
function recordSize(rec: Record<string, string>): number {
  let n = 0;
  for (const [k, v] of Object.entries(rec)) n += k.length + v.length + 3; // ~ JSON overhead per entry
  return n;
}

// ---------------------------------------------------------------- prefs CRUD

/** Merged read-only view: global + session overlay (session keys win). Never throws. */
export function getPrefs(sessionID?: string): Record<string, string> {
  const out: Record<string, string> = { ...globalPrefs };
  const key = (sessionID ?? "").trim();
  if (!key) return out;
  const ov = touch(overlayBySession, key);
  if (ov) Object.assign(out, ov);
  return out;
}

/** Serialized size of the merged view for a session (chars). */
export function prefsSize(sessionID?: string): number {
  return recordSize(getPrefs(sessionID));
}

function checkMergedCap(merged: Record<string, string>): void {
  const n = recordSize(merged);
  if (n > MAX_PREFS_CHARS) {
    throw new Error(`${PREFS_DISTILL_HINT} (got ~${n} chars, max ${MAX_PREFS_CHARS}).`);
  }
}

function cleanValue(value: string): string {
  const v = typeof value === "string" ? value : String(value ?? "");
  if (!v.trim()) throw new Error("preferences: value must not be empty.");
  if (v.length > 2_000) throw new Error("preferences: single value exceeds 2000 chars — distill it first.");
  return v;
}

/**
 * Set one key. Without sessionID writes the global; with sessionID writes
 * that session's overlay only. Over-limit merged results are REFUSED.
 */
export function appendPref(key: string, value: string, sessionID?: string): Record<string, string> {
  const k = mustKey(key);
  const v = cleanValue(value);
  const sid = (sessionID ?? "").trim();
  if (!sid) {
    const next = { ...globalPrefs, [k]: v };
    checkMergedCap(next);
    globalPrefs[k] = v;
    return { ...globalPrefs };
  }
  const id = mustSession(sid);
  const ov = touch(overlayBySession, id) ?? {};
  const nextOv = { ...ov, [k]: v };
  checkMergedCap({ ...globalPrefs, ...nextOv });
  overlayBySession.delete(id);
  overlayBySession.set(id, nextOv);
  evictIfNeeded(overlayBySession);
  return { ...globalPrefs, ...nextOv };
}

/**
 * Batch merge with per-key dedup (later entries win; same-scope repeat keys
 * collapse to the last value). Without sessionID merges into the global;
 * with sessionID merges into that session's overlay only.
 * Over-limit merged results are REFUSED (nothing is partially written).
 */
export function mergePrefs(entries: Record<string, string>, sessionID?: string): Record<string, string> {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("preferences: entries must be a string->string object.");
  }
  const cleaned: Record<string, string> = {};
  for (const [rawK, rawV] of Object.entries(entries)) cleaned[mustKey(rawK)] = cleanValue(rawV);
  const sid = (sessionID ?? "").trim();
  if (!sid) {
    const next = { ...globalPrefs, ...cleaned };
    checkMergedCap(next);
    for (const [k, v] of Object.entries(cleaned)) globalPrefs[k] = v;
    return { ...globalPrefs };
  }
  const id = mustSession(sid);
  const ov = touch(overlayBySession, id) ?? {};
  const nextOv = { ...ov, ...cleaned };
  checkMergedCap({ ...globalPrefs, ...nextOv });
  overlayBySession.delete(id);
  overlayBySession.set(id, nextOv);
  evictIfNeeded(overlayBySession);
  return { ...globalPrefs, ...nextOv };
}

/** Delete one key from a scope (global when no sessionID, else that session's overlay). */
export function deletePref(key: string, sessionID?: string): boolean {
  const k = mustKey(key);
  const sid = (sessionID ?? "").trim();
  if (!sid) {
    if (!(k in globalPrefs)) return false;
    delete globalPrefs[k];
    return true;
  }
  const id = mustSession(sid);
  const ov = touch(overlayBySession, id);
  if (!ov || !(k in ov)) return false;
  delete ov[k];
  overlayBySession.delete(id);
  overlayBySession.set(id, ov);
  return true;
}

// ---------------------------------------------------------------- excerpt collector (auto-update data layer)

/**
 * Collect one dialogue fragment for later model-side distillation.
 * Each entry is head-kept to MAX_EXCERPT_CHARS; per session keeps the
 * latest MAX_EXCERPTS_PER_SESSION (older dropped, LRU across sessions).
 * Pure data collection — never calls a model. Returns the stored count.
 */
export function recordExcerpt(sessionID: string, text: string): number {
  const id = mustSession(sessionID);
  const raw = typeof text === "string" ? text : String(text ?? "");
  const t = raw.trim();
  if (!t) throw new Error("preferences: excerpt must not be empty.");
  const kept = t.length > MAX_EXCERPT_CHARS ? t.slice(0, MAX_EXCERPT_CHARS) : t;
  const list = touch(excerptsBySession, id) ?? [];
  list.push(kept);
  while (list.length > MAX_EXCERPTS_PER_SESSION) list.shift();
  excerptsBySession.delete(id);
  excerptsBySession.set(id, list);
  evictIfNeeded(excerptsBySession);
  evictIfNeeded(overlayBySession);
  return list.length;
}

export interface PendingDistill {
  sessionID: string;
  /** Oldest-first excerpt list (copy). Empty when nothing was recorded. */
  excerpts: string[];
  excerptCount: number;
  /** Current profile snapshot for the model to summarize against. */
  currentPersona: string;
  currentPrefs: Record<string, string>;
  /** Copy-paste instruction for the model; the model then calls merge back. */
  hint: string;
}

/**
 * Return the pending distill package for a session: buffered excerpts +
 * current profile snapshot. The MODEL summarizes this (outside this module)
 * and writes back via mergePrefs()/setPersona(). Does not clear the buffer
 * (call clearExcerpts() after a successful merge). Pure data layer.
 */
export function pendingDistill(sessionID: string, currentPersona = ""): PendingDistill {
  const id = mustSession(sessionID);
  const list = touch(excerptsBySession, id) ?? [];
  return {
    sessionID: id,
    excerpts: [...list],
    excerptCount: list.length,
    currentPersona: typeof currentPersona === "string" ? currentPersona : String(currentPersona ?? ""),
    currentPrefs: getPrefs(id),
    hint:
      "Summarize the excerpts into key->value preference updates (keep each value <= 2000 chars, total <= 15k), " +
      "then write back via nightmare_prefs append/merge. Call nightmare_profile_distill/clearExcerpts only after merging.",
  };
}

/** Drop a session's buffered excerpts (call after a successful model merge). Returns dropped count. */
export function clearExcerpts(sessionID: string): number {
  const id = mustSession(sessionID);
  const list = excerptsBySession.get(id) ?? [];
  excerptsBySession.delete(id);
  return list.length;
}

/** Buffered excerpt count for a session (0 when none). Never throws on blank input. */
export function excerptCount(sessionID: string): number {
  const key = (sessionID ?? "").trim();
  if (!key) return 0;
  return excerptsBySession.get(key)?.length ?? 0;
}

/** Introspection for tests/diagnostics only. */
export function prefsSessionCount(): number {
  return Math.max(overlayBySession.size, excerptsBySession.size);
}
