// src/persona.ts — user-defined persona (tone & identity for daily chat).
//
// Pure in-memory data layer: no timers, no IO, no model calls, zero runtime deps.
// Wiring into index.ts tools is done by the Orchestrator (see docs/PROFILE.md).
//
// Memory model: one global text + per-session override layer (max 50 sessions
// LRU). A session with no override reads the global. Process restart clears
// everything (in-memory only, no persistence).

/** Storage cap: persona text must not exceed this (chars). */
export const MAX_PERSONA_CHARS = 10_000;

/** Max sessions held in the override layer (LRU-evicted). */
const MAX_SESSIONS = 50;

/** Hint returned when a write is refused for exceeding the cap. */
export const PERSONA_DISTILL_HINT =
  "persona: text exceeds 10k chars — refused. Call nightmare_profile_distill first (model summarizes old text + new points), then set again.";

let globalPersona = "";
let globalRevision = 0;
let globalPersonaListener: ((text: string) => void) | null = null;

/**
 * Register a sink for global-persona writes (index.ts persists it to config).
 * Session overrides never fire it. Callback errors are swallowed: persistence
 * must never fail a user write that already succeeded in memory.
 */
export function onGlobalPersonaChange(listener: ((text: string) => void) | null): void {
  globalPersonaListener = listener;
}

/** Session override layer: sessionID -> persona text (set only, never falls back to ""). */
const overrideBySession = new Map<string, { text: string; revision: number }>();

function mustSession(sessionID: string): string {
  const s = (sessionID ?? "").trim();
  if (!s) throw new Error("persona: sessionID is required.");
  return s;
}

function touch(sessionID: string): void {
  const v = overrideBySession.get(sessionID);
  if (v !== undefined) {
    overrideBySession.delete(sessionID);
    overrideBySession.set(sessionID, v);
  }
}

function insertCapped(sessionID: string, text: string, revision: number): void {
  if (overrideBySession.has(sessionID)) overrideBySession.delete(sessionID);
  overrideBySession.set(sessionID, { text, revision });
  while (overrideBySession.size > MAX_SESSIONS) {
    const oldest = overrideBySession.keys().next();
    if (oldest.done) break;
    overrideBySession.delete(oldest.value);
  }
}

function checkCap(text: string): void {
  if (text.length > MAX_PERSONA_CHARS) {
    throw new Error(
      `${PERSONA_DISTILL_HINT} (got ${text.length} chars, max ${MAX_PERSONA_CHARS}).`,
    );
  }
}

/**
 * Read persona. Session override wins when set; otherwise the global text.
 * Read-only; refreshes LRU only when an override exists. Never throws.
 */
export function getPersona(sessionID?: string): string {
  const key = (sessionID ?? "").trim();
  if (!key) return globalPersona;
  const ov = overrideBySession.get(key);
  if (ov === undefined) return globalPersona;
  touch(key);
  return ov.text;
}

/**
 * Overwrite persona. Without sessionID writes the global; with sessionID
 * writes that session's override layer only (global untouched).
 * Over-limit writes are REFUSED (throw + distill hint) — never truncated.
 */
export function setPersona(text: string, sessionID?: string): string {
  const next = typeof text === "string" ? text : String(text ?? "");
  checkCap(next);
  const key = (sessionID ?? "").trim();
  if (!key) {
    globalPersona = next;
    globalRevision += 1;
    try {
      globalPersonaListener?.(globalPersona);
    } catch {
      /* persistence must never break the in-memory write */
    }
    return globalPersona;
  }
  const sid = mustSession(key);
  const prev = overrideBySession.get(sid)?.revision ?? 0;
  insertCapped(sid, next, prev + 1);
  return next;
}

/** Drop one session override (falls back to global afterwards). Returns true when an override existed. */
export function clearPersonaOverride(sessionID: string): boolean {
  return overrideBySession.delete(mustSession(sessionID));
}

/** Mutation revision: global when no sessionID, else that session's override (0 when unset). Never throws. */
export function personaRevision(sessionID?: string): number {
  const key = (sessionID ?? "").trim();
  if (!key) return globalRevision;
  return overrideBySession.get(key)?.revision ?? 0;
}

// ---------------------------------------------------------------- distill helper
//
// The module NEVER calls a model. distill is executed by the model via the
// nightmare_profile_distill tool; this helper only builds the splice input
// (old text + new points, head-truncated to the cap) plus version metadata
// so the Orchestrator can bind conclusions to a revision.

export interface PersonaDistillInput {
  oldText: string;
  newPoints: string;
  /** Spliced prompt text, head-kept within maxChars (old tail dropped first). */
  prompt: string;
  truncated: boolean;
  baseRevision: number;
  maxChars: number;
}

/**
 * Build the distill prompt input: old persona + new points. Pure splice —
 * the MODEL performs the actual compression. Old text is head-kept and cut
 * first so the result fits maxChars (defaults to MAX_PERSONA_CHARS).
 */
export function buildPersonaDistillInput(
  oldText: string,
  newPoints: string,
  sessionID?: string,
  maxChars: number = MAX_PERSONA_CHARS,
): PersonaDistillInput {
  const old = typeof oldText === "string" ? oldText : String(oldText ?? "");
  const extra = typeof newPoints === "string" ? newPoints : String(newPoints ?? "");
  const key = (sessionID ?? "").trim();
  const baseRevision = key ? (overrideBySession.get(key)?.revision ?? 0) : globalRevision;
  const head = `Summarize/compress the following persona into <= ${maxChars} chars, preserving tone, identity and hard constraints. Old persona:\n---\n`;
  const mid = `\n---\nNew points to fold in:\n---\n`;
  const budget = Math.max(0, maxChars - head.length - mid.length - extra.length);
  let kept = old;
  let truncated = false;
  if (kept.length > budget) {
    kept = kept.slice(0, Math.max(0, budget));
    truncated = true;
  }
  return { oldText: old, newPoints: extra, prompt: `${head}${kept}${mid}${extra}`, truncated, baseRevision, maxChars };
}

/** Introspection for tests/diagnostics only. */
export function personaSessionCount(): number {
  return overrideBySession.size;
}
