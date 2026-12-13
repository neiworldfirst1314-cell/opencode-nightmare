// session-state.ts — durable per-session overrides (settings / disabled / budget baseline).
//
// Why this exists
// ---------------
// Session settings used to be in-memory only: a TUI/server restart silently
// reverted every session edit to the global defaults, and the sidebar "plugin
// off" switch flipped back on. That is wrong for a long-lived session. This
// module persists ONLY per-session state, keyed by session id:
//   - settings: the same subset `settings.set {scope:"session"}` accepts
//   - disabled: the per-session plugin switch (`session.set`)
//   - usageBaseline: /budget-refresh baseline (tokens/usd) so the reset
//     survives a reconnect and the host's cumulative usage cannot re-kill it
//
// Global defaults still live in nightmare.config.json. New sessions have no
// entry here, so they still inherit the global defaults.
//
// Storage: $NIGHTMARE_SESSION_STATE, else $XDG_STATE_HOME/opencode/nightmare/
// sessions.json, else ~/.local/state/opencode/nightmare/sessions.json
// (Windows: %LOCALAPPDATA%\opencode\nightmare\sessions.json when set).
// Atomic write (tmp + rename), LRU-capped at 100 sessions, no secrets beyond
// what the user already put into session settings.
//
// Zero runtime deps; Node >= 18.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const MAX_PERSISTED_SESSIONS = 100
export const SESSION_STATE_VERSION = 1

export interface PersistedUsageBaseline {
  tokens: number
  usd: number
  /** Delegated subtree totals at reset time (optional: older files omit them). */
  subtreeTokens?: number
  subtreeUsd?: number
}

export interface PersistedSession {
  /** Last write time (ms). Used for LRU pruning only. */
  updatedAt: number
  disabled?: boolean
  /** Session-scope settings overlay (validated by the server before it lands here). */
  settings?: Record<string, unknown>
  usageBaseline?: PersistedUsageBaseline
}

export interface PersistedSessionState {
  version: number
  sessions: Record<string, PersistedSession>
}

export function sessionStatePath(): string {
  const explicit = process.env.NIGHTMARE_SESSION_STATE?.trim()
  if (explicit) return path.resolve(explicit)
  const xdg = process.env.XDG_STATE_HOME?.trim()
  if (xdg) return path.join(path.resolve(xdg), "opencode", "nightmare", "sessions.json")
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA?.trim()
    if (local) return path.join(path.resolve(local), "opencode", "nightmare", "sessions.json")
  }
  return path.join(os.homedir(), ".local", "state", "opencode", "nightmare", "sessions.json")
}

function emptyState(): PersistedSessionState {
  return { version: SESSION_STATE_VERSION, sessions: {} }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function cleanAmount(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function cleanSession(v: unknown, fallbackAt: number): PersistedSession | null {
  if (!isRecord(v)) return null
  const out: PersistedSession = {
    updatedAt: Number.isFinite(Number(v.updatedAt)) ? Number(v.updatedAt) : fallbackAt,
  }
  if (typeof v.disabled === "boolean") out.disabled = v.disabled
  if (isRecord(v.settings)) out.settings = v.settings
  if (isRecord(v.usageBaseline)) {
    const baseline: PersistedUsageBaseline = {
      tokens: cleanAmount(v.usageBaseline.tokens),
      usd: cleanAmount(v.usageBaseline.usd),
    }
    if (v.usageBaseline.subtreeTokens !== undefined) {
      baseline.subtreeTokens = cleanAmount(v.usageBaseline.subtreeTokens)
    }
    if (v.usageBaseline.subtreeUsd !== undefined) {
      baseline.subtreeUsd = cleanAmount(v.usageBaseline.subtreeUsd)
    }
    out.usageBaseline = baseline
  }
  return out
}

function readFileState(file: string): PersistedSessionState {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return emptyState()
  }
  if (!isRecord(raw) || !isRecord(raw.sessions)) return emptyState()
  const state = emptyState()
  for (const [sid, rec] of Object.entries(raw.sessions)) {
    if (!sid) continue
    const clean = cleanSession(rec, Date.now())
    if (clean) state.sessions[sid] = clean
  }
  return state
}

// A different OpenCode worker can atomically replace the file on reset.
function revision(file: string): string {
  try {
    const stat = fs.statSync(file)
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`
  } catch { return "" }
}
let cachedRevision = ""
let cachedPath = ""
let cachedState: PersistedSessionState | null = null

// Monotonic write clock: burst writes inside the same millisecond must still
// order deterministically, otherwise the LRU "newest 100" prune can evict the
// wrong record when many `updatedAt` values tie.
let lastStamp = 0
function nextUpdatedAt(): number {
  const now = Date.now()
  lastStamp = now > lastStamp ? now : lastStamp + 1
  return lastStamp
}

function currentState(): PersistedSessionState {
  const file = sessionStatePath()
  const rev = revision(file)
  if (!cachedState || cachedPath !== file || cachedRevision !== rev) {
    cachedRevision = rev
    cachedPath = file
    cachedState = readFileState(file)
  }
  return cachedState
}

function prune(state: PersistedSessionState): void {
  const entries = Object.entries(state.sessions)
  if (entries.length <= MAX_PERSISTED_SESSIONS) return
  entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
  const keep = new Set(entries.slice(0, MAX_PERSISTED_SESSIONS).map(([sid]) => sid))
  for (const sid of Object.keys(state.sessions)) {
    if (!keep.has(sid)) delete state.sessions[sid]
  }
}

function writeFileState(file: string, state: PersistedSessionState): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8")
    fs.renameSync(tmp, file)
    cachedRevision = revision(file)
    return true
  } catch {
    return false
  }
}

/** Read the persisted state (cached per path). Never throws. */
export function loadSessionState(): PersistedSessionState {
  return currentState()
}

/**
 * Merge one session record and persist. Returns false when the disk write
 * failed (the in-memory cache still has the change; callers report honestly).
 */
export function patchSessionState(
  sessionID: string,
  patch: Partial<Omit<PersistedSession, "updatedAt">>,
): boolean {
  const sid = String(sessionID || "default")
  const state = currentState()
  const prev = state.sessions[sid] ?? { updatedAt: Date.now() }
  const next: PersistedSession = { ...prev, ...patch, updatedAt: nextUpdatedAt() }
  if (patch.settings === undefined) {
    if (prev.settings) next.settings = prev.settings
    else delete next.settings
  }
  if (patch.usageBaseline === undefined) {
    if (prev.usageBaseline) next.usageBaseline = prev.usageBaseline
    else delete next.usageBaseline
  }
  if (patch.disabled === undefined) {
    if (prev.disabled) next.disabled = prev.disabled
    else delete next.disabled
  }
  state.sessions[sid] = next
  prune(state)
  return writeFileState(cachedPath, state)
}

/** Drop one session record (used by tests / future reset-all). */
export function forgetSessionState(sessionID: string): boolean {
  const sid = String(sessionID || "default")
  const state = currentState()
  if (!(sid in state.sessions)) return true
  delete state.sessions[sid]
  return writeFileState(cachedPath, state)
}
