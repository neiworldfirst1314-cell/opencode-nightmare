import type { RGBA } from "@opentui/core"
import type { CumulativeUsageSnapshot, SettingsSnapshot, StatusSnapshot } from "../settings-rpc.js"

export type PermissionMode = "sandbox" | "full"
export type BudgetUnit = "tokens" | "usd"
export type ContextAction = "ask" | "compact"
export type MirrorTarget = "persona" | "prefs" | "both"
export type SettingsScope = "session" | "global"
export type SettingKey =
  | "permissionsMode"
  | "refineAfterAccept"
  | "mirrorTarget"
  | "mirrorModel"
  | "orchestratorPersona"
  | "subagentConcurrency"
  | "maxFixRounds"
  | "disabledTools"
  | "budgetSoft"
  | "budgetHard"
  | "context"
export type ModelUsage = StatusSnapshot["models"][number]
type Phase = "idle" | "loading" | "ready" | "error"
export type Color = string | RGBA | undefined

/**
 * Read-only fork/session-structure view (mirrors the server's `fork.view`
 * payload; declared locally so the TUI bundle never imports server runtime).
 */
export interface ForkTreeNode {
  id: string
  short: string
  title: string
  parentID: string | null
  forkSessionID: string | null
  depth: number
  current: boolean
  subagent: boolean
}
export interface ForkView {
  sessionID: string
  isSubagent: boolean
  parentID: string | null
  fork: {
    hasFork: boolean
    runID: string | null
    stage: string | null
    takenAt: string | null
    todoTotal: number
    todoDone: number
    tokens: number
    usd: number
    truncated: boolean
  }
  tree: ForkTreeNode[]
  truncated: boolean
  note: string
}
export interface ForkCacheEntry {
  phase: Phase
  view: ForkView | null
  error: string
  at: number
}

export interface SessionCache {
  phase: Phase
  snapshot: StatusSnapshot | null
  error: string
  /** Host cumulative tokens/cost (session.get or session.usage.updated). null = unknown, NOT 0. */
  host: CumulativeUsageSnapshot | null
  /** Last read attempt (used for rate limiting). */
  at: number
  /** Last successful snapshot time (shown as "as of"; stays put on errors). */
  fetchedAt: number
}

export interface SettingsCache {
  phase: Phase
  snapshot: SettingsSnapshot | null
  error: string
  at: number
  /** Effective-settings owner: session id ("" = global scope). */
  sid: string
  scope: SettingsScope
}

/**
 * Quota cache for the right rail. Mirrors the subset of `QuotaStateSummary`
 * the rows need; declared locally so the TUI bundle never imports server
 * runtime (node:fs/os/path). Provider lists come from `quota.get {json:true}`.
 */
export interface QuotaProviderView {
  providerId: string
  ageMs: number | null
  entries: { value?: string; percentRemaining?: number; resultType?: string }[]
}
export interface QuotaStateView {
  exists: boolean
  providers: QuotaProviderView[]
  /** Live provider /usage rows from `quota.get {json:true}` (server-probed). */
  live?: QuotaLiveView[]
}

/** Structural subset of QuotaLiveProvider; numbers stay exact, nothing is invented. */
export interface QuotaLiveView {
  providerId: string
  ok: boolean
  remaining?: number
  balance?: number
  unit?: string
  plan?: string
  weekly?: { used?: number; limit?: number }
  monthly?: { used?: number; limit?: number }
  today?: { cost?: number }
  error?: string
}
export interface QuotaCache {
  phase: Phase
  state: QuotaStateView | null
  error: string
  /** Last read attempt (rate-limited like status). */
  at: number
}

export interface TuiCache {
  sessions: Record<string, SessionCache>
  settings: Record<string, SettingsCache>
  quota: QuotaCache
  /** Fork/session-structure view per session (`fork.view`). */
  forks: Record<string, ForkCacheEntry>
}

export interface Limit {
  limit: number
  unit: BudgetUnit
}

export interface SettingsSetReply {
  ok: boolean
  applied: string[]
  rejected: string[]
  toolsMissing: string[]
  snapshot: SettingsSnapshot | null
  error: string
}

export interface RpcApi {
  statusGet: (sessionID: string) => Promise<unknown>
  /** Optional capabilities: absence is reported as unavailable, not faked. */
  forkView: ((sessionID: string) => Promise<unknown>) | null
  settingsGet: ((input?: unknown) => Promise<unknown>) | null
  settingsSet: ((patch: Record<string, unknown>) => Promise<unknown>) | null
  sessionSet: ((sessionID: string, disabled: boolean) => Promise<unknown>) | null
  clockClear: ((sessionID: string) => Promise<unknown>) | null
  toolsGet: (() => Promise<unknown>) | null
  budgetReset: ((sessionID: string) => Promise<unknown>) | null
  quotaGet: ((input?: { provider?: string; json?: boolean }) => Promise<unknown>) | null
}

export interface ThemeView {
  text: Color
  muted: Color
  success: Color
  warning: Color
  error: Color
  hover: Color
}
