// opencode-nightmare — lightweight OpenCode v2 plugin (single entry, zero runtime deps).
// Loads via opencode.json: { "plugins": ["file://./opencode-nightmare/src/index.ts"] }
// No plugin.json needed. No oh-my-opencode dependency. Node builtins + type-only peer only.
// Single-entry wiring: usage counters (./usage.js), sidebar view (./omo.js) and
// repo/branch/CI ops (./repoOps.js) are imported here; sibling modules never
// import runtime values back (they use `import type` only) so there is no cycle.
import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import {
  extractUsageFromEvent,
  recordUsage,
  incCompact,
  getCompactCount,
  estimateTokens,
  getUsageStats,
} from "./usage.js"
import {
  clampDualBudget,
  checkSoft,
  checkHard,
  assertNotKilled,
  DEFAULT_SOFT,
  DEFAULT_HARD,
} from "./budget.js"
import type { BudgetTrack } from "./budget.js"
import { defaultTodoStore, asLegacyTodoStore } from "./todo.js"
import type { TodoSnapshot as TodoForkSnapshot } from "./todo.js"
import {
  createAssesserTool,
  resolveAssesserConfig,
  shouldTriggerAssess,
  assess,
} from "./agents/assesser.js"
import type { AssesserVerdict, AssesserConfig } from "./agents/assesser.js"
import { createTestflightTool } from "./agents/testflight.js"
import { createMirrorTool, resolveMirrorConfig, applyMirrorResult } from "./agents/mirror.js"
import type { MirrorTarget } from "./agents/mirror.js"
import {
  forkSession,
  restoreFork,
  decideAfterAssess,
  createRunNightmareTool,
  shouldTriggerRunAssess,
  markRunAssessing,
  isRunConclusionStale,
  MAX_FIX_ROUNDS,
} from "./agents/pipeline.js"
import type { SessionFork, RestorePlan, RunRecord } from "./agents/pipeline.js"
import { createClockTools } from "./clock.js"
import { createSidebarTool } from "./omo.js"
import {
  listBranches,
  createBranch,
  readFileScoped,
  writeFileScoped,
  previewCiWrite,
  applyCiConfig,
  bindRepoRoot,
  verifyTargetRepo,
  getGitTokenFromEnv,
} from "./repoOps.js"
import type { CiTemplateName } from "./repoOps.js"
import { getPersona, setPersona, buildPersonaDistillInput } from "./persona.js"
import {
  getPrefs,
  appendPref,
  mergePrefs,
  recordExcerpt,
  pendingDistill,
  clearExcerpts,
} from "./preferences.js"

// Re-exported for backward compat (single-entry API surface); impl lives in usage.ts.
export { recordUsage, estimateTokens }

// ---------------------------------------------------------------- config schema
export type BudgetUnit = "tokens" | "usd"
export type ContextAction = "ask" | "compact"
export type PermissionMode = "sandbox" | "full"

export interface NightmarePermissions {
  /** sandbox (default): extra advisory on non-nightmare_* tools; full: no extra intercept. Denylist enforced in both. */
  mode: PermissionMode
}

export interface NightmareConfig {
  /** 双轨预算：soft 仅参考 warn（永不阻断），hard 阻断并粘滞 kill（含 commit）。 */
  budget: { soft: BudgetTrack; hard: BudgetTrack }
  context: { warnAt: number; forceAt: number; action: ContextAction }
  disabledTools: string[]
  /** 全局权限开关：sandbox（默认）| full；denylist 两档都强制执行、full 也绕不过。 */
  permissions: NightmarePermissions
  /** Default false = never auto-commit. Autonomous commit below is staged-only. */
  autoCommit: boolean
  repo: { maxFiles: number; maxBytes: number; maxDepth: number }
  /** 验收通过后是否做一次细化（默认 false；未设置时走 NIGHTMARE_REFINE_AFTER_ACCEPT 环境变量）。 */
  refineAfterAccept?: boolean
  /** 工具结果文本自动记入偏好片段缓冲（默认 true；失败/超限不抛，静默跳过）。 */
  profileAutoCollect: boolean
  /** 画像总结默认目标（默认 both；未设置时走 NIGHTMARE_MIRROR_TARGET 环境变量）。 */
  mirror?: { target?: MirrorTarget }
}

export const DEFAULT_CONFIG: NightmareConfig = {
  budget: { soft: { ...DEFAULT_SOFT }, hard: { ...DEFAULT_HARD } },
  context: { warnAt: 0.7, forceAt: 0.9, action: "ask" },
  disabledTools: ["question"],
  permissions: { mode: "sandbox" },
  autoCommit: false,
  profileAutoCollect: true,
  repo: { maxFiles: 200, maxBytes: 65_536, maxDepth: 5 },
}

/** H-2 global hard caps: no caller / config may exceed these. */
export const HARD_MAX_BYTES = 256 * 1024 // 256 KiB
export const HARD_MAX_DIFF_LINES = 50

function clampBytes(v: unknown, fb: number): number {
  const n = numArg(v, fb)
  if (!Number.isFinite(n) || n <= 0) return Math.min(fb, HARD_MAX_BYTES)
  return Math.min(Math.floor(n), HARD_MAX_BYTES)
}

function clamp01(n: number, fb: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fb
}

/** 双轨预算限额清洗：非有限/<=0 回退 fb（与 budget.ts cleanTrack 同规则）。 */
function cleanBudgetLimit(v: unknown, fb: number): number {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) && (n as number) > 0 ? Math.floor(n as number) : fb
}

function cleanBudgetUnit(v: unknown, fb: BudgetUnit): BudgetUnit {
  return v === "usd" ? "usd" : v === "tokens" ? "tokens" : fb
}

/** Config resolution: explicit > NIGHTMARE_CONFIG file > ./nightmare.config.json > env > defaults. */
export async function loadConfig(explicit?: Partial<NightmareConfig>): Promise<NightmareConfig> {
  const cfg: NightmareConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG))
  let fileBudget: unknown // first-hit file's budget fragment (new/legacy detection)
  const candidates = [
    process.env.NIGHTMARE_CONFIG,
    path.join(process.cwd(), "nightmare.config.json"),
  ].filter(Boolean) as string[]
  for (const f of candidates) {
    try {
      const raw = JSON.parse(await fs.readFile(f, "utf8"))
      deepMerge(cfg, raw)
      fileBudget = (raw as { budget?: unknown })?.budget
      break // first hit wins (explicit file > cwd file)
    } catch { /* missing/unreadable → next */ }
  }
  // light env overrides (no extra dep)
  // NOTE: env names are legacy single-budget names; they fill BOTH shapes so
  // the later dual resolution picks them up whichever style wins.
  if (process.env.NIGHTMARE_BUDGET_LIMIT) {
    const v = Number(process.env.NIGHTMARE_BUDGET_LIMIT)
    if (Number.isFinite(v) && v > 0) {
      const raw = cfg.budget as unknown as Record<string, unknown>
      raw.limit = v
      for (const k of ["soft", "hard"] as const) {
        const t = ((raw[k] ?? {}) as Record<string, unknown>)
        t.limit = v
        raw[k] = t
      }
    }
  }
  if (process.env.NIGHTMARE_BUDGET_UNIT === "tokens" || process.env.NIGHTMARE_BUDGET_UNIT === "usd") {
    const raw = cfg.budget as unknown as Record<string, unknown>
    raw.unit = process.env.NIGHTMARE_BUDGET_UNIT
    for (const k of ["soft", "hard"] as const) {
      const t = ((raw[k] ?? {}) as Record<string, unknown>)
      t.unit = process.env.NIGHTMARE_BUDGET_UNIT
      raw[k] = t
    }
  }
  if (process.env.NIGHTMARE_DISABLED_TOOLS) {
    cfg.disabledTools = process.env.NIGHTMARE_DISABLED_TOOLS.split(",").map((s) => s.trim()).filter(Boolean)
  }
  if (process.env.NIGHTMARE_PERMISSIONS_MODE !== undefined) {
    const m = normalizePermissionMode(process.env.NIGHTMARE_PERMISSIONS_MODE)
    cfg.permissions = { mode: m }
  }
  if (process.env.NIGHTMARE_PROFILE_AUTOCOLLECT !== undefined) {
    const v = process.env.NIGHTMARE_PROFILE_AUTOCOLLECT.trim().toLowerCase()
    cfg.profileAutoCollect = !(v === "0" || v === "false" || v === "no" || v === "off")
  }
  if (explicit) deepMerge(cfg, explicit)
  // Dual-track budget resolution (new canonical shape).
  // Style detection reads the SOURCES (file fragment / explicit param), not the
  // merged cfg — defaults always inject soft/hard, so post-merge key sniffing
  // would misroute legacy files. Either source providing a soft/hard object
  // selects new style; otherwise the legacy { unit, limit, onExceeded } mapping
  // applies (limit → soft+hard same value; onExceeded:"stop" keeps hard
  // blocking, warn/confirm/missing keep soft-only semantics with hard parked at
  // an unreachable limit so it can never fire). Missing/garbage → defaults
  // (soft 100k tokens / hard 200k tokens, via clampDualBudget).
  {
    const isTrackObj = (b: unknown): boolean => {
      if (!b || typeof b !== "object") return false
      const t = (b as { soft?: unknown; hard?: unknown })
      return (!!t.soft && typeof t.soft === "object") || (!!t.hard && typeof t.hard === "object")
    }
    const explicitBudget = (explicit as unknown as { budget?: unknown })?.budget
    const raw = cfg.budget as unknown as Record<string, unknown>
    if (isTrackObj(fileBudget) || isTrackObj(explicitBudget)) {
      cfg.budget = clampDualBudget(
        (raw as Record<string, { limit?: unknown; unit?: unknown }>).soft,
        (raw as Record<string, { limit?: unknown; unit?: unknown }>).hard,
      )
    } else {
      const unit = cleanBudgetUnit(raw.unit, DEFAULT_SOFT.unit)
      const limit = cleanBudgetLimit(raw.limit, DEFAULT_SOFT.limit)
      if (raw.onExceeded === "stop") {
        cfg.budget = clampDualBudget({ limit, unit }, { limit, unit })
      } else {
        // warn / confirm / missing: soft-only semantics; hard parked unreachable.
        const dual = clampDualBudget({ limit, unit }, { limit, unit })
        dual.hard = { limit: Number.MAX_SAFE_INTEGER, unit: dual.hard.unit }
        cfg.budget = dual
      }
    }
  }
  cfg.context.warnAt = clamp01(cfg.context.warnAt, 0.7)
  cfg.context.forceAt = clamp01(cfg.context.forceAt, 0.9)
  if (cfg.context.forceAt < cfg.context.warnAt) cfg.context.forceAt = cfg.context.warnAt
  // permissions: invalid/missing → sandbox (fail-closed default).
  cfg.permissions = { mode: normalizePermissionMode((cfg.permissions as unknown as { mode?: unknown } | undefined)?.mode) }
  // H-2: config-provided maxBytes is clamped to the global hard cap.
  cfg.repo.maxBytes = Math.min(Math.max(1, Math.floor(cfg.repo.maxBytes || 0) || DEFAULT_CONFIG.repo.maxBytes), HARD_MAX_BYTES)
  return cfg
}

function deepMerge(dst: Record<string, any>, src: Record<string, any>): void {
  for (const [k, v] of Object.entries(src ?? {})) {
    if (v && typeof v === "object" && !Array.isArray(v) &&
        dst[k] && typeof dst[k] === "object" && !Array.isArray(dst[k])) {
      deepMerge(dst[k] as Record<string, any>, v as Record<string, any>)
    } else if (v !== undefined) {
      dst[k] = v
    }
  }
}

// ---------------------------------------------------------------- budget gates (dual-track, delegates to budget.ts)
//
// Soft = reference only (warn, never throws). Hard = kill (sticky marker +
// throw; refuses everything including commit). No confirm path exists.
export function isDualBudgetOk(cfg: NightmareConfig, sessionID: string): boolean {
  if (checkHard(cfg.budget.hard, sessionID).exceeded) return false
  return !checkSoft(cfg.budget.soft, sessionID).exceeded
}

/**
 * Hard-track-only sufficiency for fix/refine decisions (Assesser pipeline).
 * Soft-exceeded MUST NOT block rework: soft is reference-only for ordinary
 * tools (warn, never throw) and stays that way; fix/refine look at hard only.
 */
export function isHardBudgetOk(cfg: NightmareConfig, sessionID: string): boolean {
  return !checkHard(cfg.budget.hard, sessionID).exceeded
}

/**
 * Adapt the dual tracks to the { verdict, used } shape the Assesser probe
 * expects: hard-exceeded → "stop", soft-exceeded → "warn", else "ok".
 * (Read-only mapping; checkHard may arm the sticky marker as a side effect,
 * same as the after-gate — never throws here.)
 */
export function dualProbeVerdict(
  cfg: NightmareConfig,
  sessionID: string,
): { verdict: "ok" | "warn" | "stop"; used: number } {
  const hard = checkHard(cfg.budget.hard, sessionID)
  if (hard.exceeded) return { verdict: "stop", used: hard.used }
  const soft = checkSoft(cfg.budget.soft, sessionID)
  return { verdict: soft.exceeded ? "warn" : "ok", used: soft.used }
}

// ---------------------------------------------------------------- context thresholds (pure judgment, no caching)
export type ContextVerdict = "ok" | "warn" | "force"
export function checkContext(cfg: NightmareConfig, ratio: number): ContextVerdict {
  if (!(ratio >= 0)) return "ok"
  if (ratio >= cfg.context.forceAt) return "force"
  if (ratio >= cfg.context.warnAt) return "warn"
  return "ok"
}

export interface CompactResult { text: string; compacted: boolean }

/** v2 SDK shape first ({ path: { id } }), legacy shape ({ sessionID }) as fallback. */
async function callSessionCompact(host: unknown, sessionID: string): Promise<void> {
  const modern = (host as { session?: { compact?: (a?: unknown) => Promise<unknown> } } | null)?.session
  if (modern && typeof modern.compact === "function") {
    let lastErr: unknown = null
    for (const arg of [{ sessionID }, { path: { id: sessionID } }]) {
      try {
        await modern.compact(arg as never)
        return
      } catch (e) { lastErr = e }
    }
    throw lastErr instanceof Error ? lastErr : new Error("nightmare: host session.compact failed in all shapes.")
  }
  const session = (host as { client?: { session?: { compact?: (a?: unknown) => Promise<unknown> } } } | null)?.client?.session
  const fn = session?.compact
  if (typeof fn !== "function") throw new Error("nightmare: host session.compact unavailable.")
  let lastErr: unknown = null
  for (const arg of [{ path: { id: sessionID } }, { sessionID }]) {
    try {
      await fn.call(session, arg as never)
      return
    } catch (e) { lastErr = e }
  }
  throw lastErr instanceof Error ? lastErr : new Error("nightmare: host session.compact failed in all shapes.")
}

/** v2 SDK shape first ({ path: { id } }), legacy shape ({ sessionID }) as fallback. */
async function callSessionGet(host: unknown, id: string): Promise<unknown> {
  const session = (host as { client?: { session?: { get?: (a?: unknown) => Promise<unknown> } } } | null)?.client?.session
  const fn = session?.get
  if (typeof fn !== "function") throw new Error("nightmare: host session.get unavailable.")
  let lastErr: unknown = null
  for (const arg of [{ path: { id } }, { sessionID: id }]) {
    try {
      return await fn.call(session, arg as never)
    } catch (e) { lastErr = e }
  }
  throw lastErr instanceof Error ? lastErr : new Error("nightmare: host session.get failed in all shapes.")
}

/** Try host compact; degrade to a prompt string when the host lacks the API or every shape fails. */
export async function maybeCompact(host: unknown, cfg: NightmareConfig, sessionID: string): Promise<CompactResult> {
  if (cfg.context.action === "compact") {
    try {
      await callSessionCompact(host, sessionID)
      return { text: "nightmare: context forced → host compact invoked.", compacted: true }
    } catch { /* fall through to read-only prompt fallback below */ }
  }
  // action=ask or missing API → self-judgment prompt, no auto action (not counted).
  return { text: "nightmare: context threshold reached — please confirm: /compact now, or continue with reduced scope?", compacted: false }
}

// ---------------------------------------------------------------- disabled-tools gate (runs before execution)
export function isDisabled(cfg: NightmareConfig, toolName: string): boolean {
  return cfg.disabledTools.includes(toolName)
}

export function disabledMessage(toolName: string): string {
  return `nightmare: tool "${toolName}" is disabled by policy (disabledTools). Refused before execution.`
}

// ---------------------------------------------------------------- global permissions gate (sandbox|full + hard denylist)
// mode semantics (plugin-level only; host sandbox remains authoritative):
// - sandbox (default): non-nightmare_* tools get an advisory console.warn
//   (reference only, never throws); denylist below still throws.
// - full: no extra intercept on ordinary tools (silent pass); denylist below
//   still throws and CANNOT be bypassed by full mode.
// Denylist runs FIRST in tool.execute.before, before killed/budget/disabled,
// in both modes. Detection is payload-based (command-like fields + JSON
// fallback, capped) — never executes anything, only refuses to execute.
export function normalizePermissionMode(v: unknown): PermissionMode {
  const s = typeof v === "string" ? v.trim().toLowerCase() : ""
  return s === "full" ? "full" : "sandbox"
}

/** Destructive-command denylist: each entry is { id, pattern, why }. full 也绕不过。 */
export const PERMISSIONS_DENYLIST: Array<{ id: string; pattern: RegExp; why: string }> = [
  { id: "rm-rf-root", pattern: /\brm\s+[^;|&]*-[a-zA-Z]*r[a-zA-Z]*f[^;|&]*\s+(\/|\/\*|\/~|~|\$HOME)(\s|;|$)/, why: "rm -rf on / or ~ ($HOME)" },
  { id: "rm-rf-root-alt", pattern: /\brm\s+[^;|&]*-[a-zA-Z]*f[a-zA-Z]*r[^;|&]*\s+(\/|\/\*|\/~|~|\$HOME)(\s|;|$)/, why: "rm -fr on / or ~ ($HOME)" },
  { id: "rm-wildcard-root", pattern: /\brm\s+[^;|&]*\s+\/\*(\s|;|$)/, why: "rm with /* wildcard at filesystem root" },
  { id: "rm-no-preserve-root", pattern: /--no-preserve-root/, why: "rm --no-preserve-root bypasses root guard" },
  { id: "mkfs", pattern: /\bmkfs(\.\w+)?\b/, why: "mkfs formats block devices" },
  { id: "dd-to-device", pattern: /\bdd\b[^;|&]*\bof=\/dev\//, why: "dd writing to /dev/* destroys disks" },
  { id: "dd-generic", pattern: /\bdd\s+if=/, why: "dd raw copy (destructive device writes)" },
  { id: "fork-bomb", pattern: /:\(\)\s*\{\s*:\|\s*:\s*&\s*\}\s*;?\s*:/, why: ":() fork bomb" },
  { id: "pkg-install", pattern: /\b(apt-get|apt|yum|dnf|pacman|zypper|apk|brew)\b[^;|&]*\b(install|update|upgrade)\b/, why: "system package manager update/install" },
  { id: "sys-write", pattern: /(>|tee\s|\bdd\b[^;|&]*\bof=)\s*\/(etc|boot|sys|proc)\//, why: "redirect/write into /etc /boot /sys /proc" },
  { id: "sys-path-exec", pattern: /\b(chmod|chown|rm|mv|cp|ln)\b[^;|&]*\s+\/(etc|boot|sys|proc)(\/|(\s|;|$))/, why: "mutating /etc /boot /sys /proc" },
  { id: "chmod-777-root", pattern: /\bchmod\b[^;|&]*777[^;|&]*\s+\/(\s|;|$|\/\*)/, why: "chmod 777 on / (recursive world-writable root)" },
  { id: "chmod-R-777", pattern: /\bchmod\b[^;|&]*-R[^;|&]*777/, why: "chmod -R 777 (recursive world-writable)" },
]

/** Collect command-like text from a before-gate payload (capped, read-only). */
export function extractCommandText(p: Record<string, unknown>): string {
  const parts: string[] = []
  for (const k of ["command", "cmd", "script", "input", "args", "text", "toolInput", "params"]) {
    const v = (p as Record<string, unknown>)[k]
    if (typeof v === "string" && v) parts.push(v)
    else if (v && typeof v === "object") {
      try { parts.push(JSON.stringify(v)) } catch { /* ignore */ }
    }
  }
  // Fallback: whole payload (covers host-native bash/exec shapes we do not enumerate).
  try { parts.push(JSON.stringify(p)) } catch { /* ignore */ }
  return parts.join("\n").slice(0, 8_192)
}

export function matchDenyReason(text: string): string | null {
  for (const d of PERMISSIONS_DENYLIST) {
    d.pattern.lastIndex = 0
    if (d.pattern.test(text)) return `${d.id}: ${d.why}`
  }
  return null
}

export function deniedMessage(reason: string): string {
  return `nightmare: destructive command refused by denylist (${reason}). Not bypassable by permissions.mode=full.`
}

// ---------------------------------------------------------------- H-4 session privacy: redaction + field whitelist
const SECRET_RE = /(sk-[A-Za-z0-9-_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|token\s*[:=]\s*\S+|secret\s*[:=]\s*\S+|cookie\s*[:=]\s*\S+)/gi
export function redactSecrets(text: string): string {
  return text.replace(SECRET_RE, "[REDACTED]")
}

function pickSessionFields(s: unknown): unknown {
  if (s && typeof s === "object") {
    const r = s as Record<string, unknown>
    return { id: r.id ?? r.sessionID ?? null, title: r.title ?? null, createdAt: r.createdAt ?? r.created ?? null }
  }
  return s
}

// ---------------------------------------------------------------- read-only repo helpers (scoped, no full-scan cache)
// H-5: extended ignore set (large / generated dirs excluded from listing).
const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".turbo", ".hg", ".svn", ".venv", "__pycache__"])

/** H-3: safe git revision whitelist — branch/tag/short-SHA only, no leading dash. */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/\-]{0,127}$/
function sanitizeRef(ref: string): string | null {
  if (!ref) return null
  if (ref.startsWith("-") || ref.includes("..") || !REF_RE.test(ref)) return null
  return ref
}

function runGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || err.message))
      else resolve(stdout)
    })
  })
}

function safeJoin(root: string, rel: string): string {
  const abs = path.resolve(root, rel)
  if (abs !== path.resolve(root) && !abs.startsWith(path.resolve(root) + path.sep)) {
    throw new Error("nightmare: path escapes repo root.")
  }
  return abs
}

/** H-1: lexical fence + realpath double-check + regular-file assert (no TOCTOU symlink escape). */
async function safeOpenJailed(root: string, rel: string) {
  const abs = safeJoin(root, rel) // lexical fence (../)
  const realRoot = await fs.realpath(root)
  const realAbs = await fs.realpath(abs).catch(() => { throw new Error("nightmare: path does not exist or is dangling link.") })
  if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
    throw new Error("nightmare: symlink escapes repo root.")
  }
  const fh = await fs.open(realAbs, "r")
  const st = await fh.stat()
  if (!st.isFile()) { await fh.close(); throw new Error("nightmare: not a regular file.") }
  return fh
}

/** H-5: file listing with count/depth caps PLUS wall-clock deadline + visit cap; never follows symlinks. */
async function listFiles(root: string, maxFiles: number, maxDepth: number, deadlineMs = 5_000): Promise<string[]> {
  const out: string[] = []
  const deadline = Date.now() + Math.min(Math.max(deadlineMs, 1_000), 10_000)
  let visited = 0
  const MAX_VISITED = 5_000
  async function walk(dir: string, depth: number): Promise<void> {
    if (out.length >= maxFiles || depth > maxDepth || Date.now() > deadline || visited > MAX_VISITED) return
    let entries: import("node:fs").Dirent[]
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    visited += entries.length
    for (const e of entries) {
      if (out.length >= maxFiles || Date.now() > deadline || visited > MAX_VISITED) break
      if (IGNORED.has(e.name)) continue
      if (e.isSymbolicLink()) continue // never follow symlinks (loop guard)
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) await walk(abs, depth + 1)
      else if (e.isFile()) out.push(path.relative(root, abs))
    }
  }
  await walk(root, 0)
  return out
}

// ---------------------------------------------------------------- todoStore (real impl: per-session bridge over defaultTodoStore)
//
// Placeholder replaced: list/add/update bridge PER CALLER sessionID — never a
// globally bound single session (the TODO.md snippet's currentSessionID does
// not exist in index.ts context; each tool execute bridges its ctx.sessionID).
// Status transitions go through setStatus (fail-closed); when setStatus clears
// the list, the Assesser chain runs inline and only its conclusion is recorded
// (no agent is spawned here). snapshot/restore back the pipeline fork below.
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
const fixRoundsBySession = new Map<string, number>()
const forkBySession = new Map<string, { pipe: SessionFork; todo: TodoForkSnapshot | null }>()
// /run_nightmare 台账（in-memory only，≤50 sessions LRU，与 forkBySession 同模式，由
// nightmare_run 各 op 返回的 run 回写；旧结论随 todo revision 失效：新 list/close
// 删记录，终态 run 在 revision 漂移后于 todo_status 分流处丢弃）。
const runBySession = new Map<string, RunRecord>()

function touchCappedMap<V>(m: Map<string, V>, key: string, value: V): void {
  if (m.has(key)) m.delete(key)
  m.set(key, value)
  while (m.size > 50) {
    const oldest = m.keys().next().value as string | undefined
    if (oldest === undefined) break
    m.delete(oldest)
  }
}

function getFixRounds(sessionID: string): number {
  return fixRoundsBySession.get(sessionID) ?? 0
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
export function forkTodoSession(cfg: NightmareConfig, sessionID: string): SessionFork {
  const sid = sessionID || "default"
  const todos = defaultTodoStore.list(sid).map((i) => ({ id: i.id, title: i.title, done: i.status === "done" }))
  const pipe = forkSession(sid, getUsageStats(sid), todos, JSON.stringify(cfg))
  touchCappedMap(forkBySession, sid, { pipe, todo: defaultTodoStore.snapshot(sid) })
  return pipe
}

/** 回滚：只恢复 todo；usage 计数只增不减，config 快照仅记录、从不写回（见 note）。 */
export function rollbackTodoSession(sessionID: string): { restored: boolean; plan: RestorePlan | null; note: string } {
  const sid = sessionID || "default"
  const rec = forkBySession.get(sid)
  if (!rec) return { restored: false, plan: null, note: `nightmare todo rollback: no fork for session "${sid}" — nothing to restore.` }
  if (rec.todo) defaultTodoStore.restore(rec.todo)
  return {
    restored: !!rec.todo,
    plan: restoreFork(rec.pipe),
    note: rec.todo
      ? `nightmare todo rollback: session "${sid}" todo restored from fork (${rec.pipe.takenAt}); config/usage NOT restored (usage counters only move forward, config snapshot is record-only).`
      : `nightmare todo rollback: session "${sid}" had no todo list at fork — nothing to restore; config/usage never restored (record-only).`,
  }
}

// ---------------------------------------------------------------- commit policy
/** Preview-only diff; never writes. Shown in confirm mode for human approval. */
export async function commitPreview(root: string): Promise<string> {
  const status = await runGit(["status", "--short"], root).catch((e: Error) => e.message)
  const diff = await runGit(["diff", "--stat"], root).catch((e: Error) => e.message)
  return `nightmare commit preview (no commit performed):\n${status}\n---\n${diff}`
}

/** H-7: commit message whitelist (single line, safe chars). */
const COMMIT_MSG_RE = /^[\w \-.:()#]{1,200}$/

/**
 * H-7: private-repo gate for the legacy autonomous commit path.
 * Reuses repoOps.verifyTargetRepo (gh isPrivate check, token via env inside).
 * Local-only repos (no origin remote) are allowed for pure-local commits.
 */
async function assertPrivateRepo(root: string): Promise<void> {
  bindRepoRoot(root)
  try {
    await verifyTargetRepo(root, { authToken: getGitTokenFromEnv() })
  } catch (e) {
    if ((e as Error).message.includes("无 origin 远端")) return
    throw e
  }
}

// ---------------------------------------------------------------- plugin entry
interface ToolDef {
  description: string
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] }
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>
}

function strArg(v: unknown, fb = ""): string { return typeof v === "string" ? v : fb }
function numArg(v: unknown, fb: number): number {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : fb
}

async function buildNightmare(host: unknown, instanceDir: string) {
  const cfg = await loadConfig()
  const dirOf = (ctxDir?: string) =>
    ctxDir ?? (host as { directory?: string })?.directory ?? instanceDir ?? process.cwd()
  // Assesser config: explicit NightmareConfig value wins; otherwise env/default
  // via resolveAssesserConfig (NIGHTMARE_REFINE_AFTER_ACCEPT).
  const assesserCfg = resolveAssesserConfig(
    cfg.refineAfterAccept === undefined ? undefined : { refineAfterAccept: cfg.refineAfterAccept },
  )
  // Mirror config: explicit NightmareConfig value wins; otherwise env/default
  // via resolveMirrorConfig (NIGHTMARE_MIRROR_TARGET).
  const mirrorTarget = cfg.mirror?.target
  const mirrorCfg = resolveMirrorConfig(
    mirrorTarget === "persona" || mirrorTarget === "prefs" || mirrorTarget === "both"
      ? { defaultTarget: mirrorTarget }
      : undefined,
  )
  // Dual-track probe for the Assesser: hard-exceeded → "stop",
  // soft-exceeded → "warn", else "ok" (only "ok" counts as budget-sufficient).
  const dualProbe = (sid: string) => dualProbeVerdict(cfg, sid)
  const sidOf = (ctx: { sessionID?: string }) => strArg(ctx.sessionID, "default")

  const tools: Record<string, ToolDef> = {
    nightmare_git_status: {
      description: "Read-only: git status --short for the project.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => runGit(["status", "--short", "--"], dirOf(ctx.directory)),
    },
    nightmare_git_diff: {
      description: "Read-only: git diff (capped, ref allowlisted). Never commits.",
      args: { type: "object", properties: { ref: { type: "string" }, maxBytes: { type: "number" } } },
      execute: async (a, ctx) => {
        // H-3: ref allowlist + option-terminator; H-2: byte clamp.
        // NOTE: ref goes BEFORE "--" (it is a commit, not a path).
        const rawRef = strArg(a.ref).trim()
        if (rawRef && !sanitizeRef(rawRef)) throw new Error("nightmare: unsafe git ref refused.")
        const safeRef = sanitizeRef(rawRef)
        const args = safeRef ? ["diff", safeRef, "--"] : ["diff", "--"]
        const out = await runGit(args, dirOf(ctx.directory))
        return out.slice(0, clampBytes(a.maxBytes, cfg.repo.maxBytes))
      },
    },
    nightmare_git_log: {
      description: "Read-only: git log --oneline (capped lines).",
      args: { type: "object", properties: { n: { type: "number" } } },
      execute: async (a, ctx) => {
        const n = Math.min(50, Math.max(1, Math.floor(numArg(a.n, 10))))
        return runGit(["log", "--oneline", "--max-count", String(n), "--"], dirOf(ctx.directory))
      },
    },
    nightmare_file_list: {
      description: "Scoped file listing (ignores node_modules/.git/dist, depth+count+time capped).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => listFiles(dirOf(ctx.directory), cfg.repo.maxFiles, cfg.repo.maxDepth),
    },
    nightmare_file_read: {
      description: "Read-only single file read (byte-capped, root-jailed, symlink-checked).",
      args: {
        type: "object",
        properties: { path: { type: "string" }, maxBytes: { type: "number" } },
        required: ["path"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        const fh = await safeOpenJailed(root, strArg(a.path)) // H-1
        try {
          const buf = Buffer.alloc(clampBytes(a.maxBytes, cfg.repo.maxBytes)) // H-2
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
          return buf.subarray(0, bytesRead).toString("utf8")
        } finally { await fh.close() }
      },
    },
    nightmare_session_list: {
      description: "Describe current session only (read-only). Cross-session listing disabled.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => {
        // H-4: no cross-session listing; no transcript leaves this tool.
        const sid = strArg((ctx as { sessionID?: string }).sessionID, "")
        if (!sid) return "nightmare: no active sessionID in context; listing disabled."
        return { sessionID: sid, note: "nightmare: cross-session listing disabled by policy." }
      },
    },
    nightmare_session_read: {
      description: "Read current session transcript only (read-only, redacted).",
      args: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      execute: async (a, ctx) => {
        // H-4: current-session only + field whitelist + secret redaction.
        // Dual-shape read: v2 SDK { path: { id } } first, legacy { sessionID }
        // fallback; an API that exists but throws still falls back to the
        // read-only string (never throws for read failures).
        const current = strArg((ctx as { sessionID?: string }).sessionID, "")
        const wanted = strArg(a.sessionID)
        if (!current || wanted !== current) throw new Error("nightmare: cross-session read refused.")
        try {
          const raw = await callSessionGet(host, wanted)
          const summary = pickSessionFields(raw)
          return redactSecrets(JSON.stringify(summary).slice(0, HARD_MAX_BYTES))
        } catch {
          return "nightmare: host session.get unavailable (read-only fallback)."
        }
      },
    },
    // Read-only sidebar view (omo lane): renders settings/todo/tokens/compacts.
    // Usage numbers come from the usage interface; the sidebar never counts itself.
    // tokens slot = dual-track SOFT used (reference); compacts = host/usage counter.
    nightmare_sidebar: createSidebarTool(
      cfg,
      (sid) => checkSoft(cfg.budget.soft, sid).used,
      (sid) => getCompactCount(sid),
    ),
    // ---- repoOps lane: branch / scoped file R/W / restricted CI (6 tools) ----
    nightmare_branch_list: {
      description: "Read-only: list local+remote branch names (allowlisted, capped at 200).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => listBranches(dirOf(ctx.directory), { authToken: getGitTokenFromEnv() }),
    },
    nightmare_branch_create: {
      description: "Create a branch (requires confirm:true + private-repo check + audit).",
      args: {
        type: "object",
        properties: {
          name: { type: "string" }, baseRef: { type: "string" },
          confirm: { type: "boolean" }, reason: { type: "string" },
        },
        required: ["name", "confirm"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        bindRepoRoot(root)
        return createBranch(root, strArg(a.name), {
          baseRef: typeof a.baseRef === "string" && a.baseRef ? a.baseRef : undefined,
          auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
          authToken: getGitTokenFromEnv(), // env-only credential, never argv/disk/log
        })
      },
    },
    nightmare_repo_read: {
      description: "Scoped file read inside repo root (realpath-checked, byte-capped).",
      args: {
        type: "object",
        properties: { path: { type: "string" }, maxBytes: { type: "number" } },
        required: ["path"],
      },
      execute: async (a, ctx) => readFileScoped(dirOf(ctx.directory), strArg(a.path), {
        maxBytes: clampBytes(a.maxBytes, cfg.repo.maxBytes),
      }),
    },
    nightmare_repo_write: {
      description: "Scoped file write inside repo root (requires confirm:true + private-repo check + audit).",
      args: {
        type: "object",
        properties: {
          path: { type: "string" }, content: { type: "string" },
          confirm: { type: "boolean" }, reason: { type: "string" },
        },
        required: ["path", "content", "confirm"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        bindRepoRoot(root)
        return writeFileScoped(root, strArg(a.path), strArg(a.content), {
          auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
          authToken: getGitTokenFromEnv(), // env-only credential, never argv/disk/log
        })
      },
    },
    nightmare_ci_preview: {
      description: "Render restricted CI template + preview diff (read-only, never writes).",
      args: {
        type: "object",
        properties: {
          template: { type: "string", enum: ["node-ci"] },
          nodeVersion: { type: "string", enum: ["18", "20", "22"] },
        },
        required: ["template"],
      },
      execute: async (a, ctx) => {
        const t = strArg(a.template)
        if (t !== "node-ci") throw new Error("nightmare: CI template not in allowlist (only: node-ci).")
        const template: CiTemplateName = t
        const nv = strArg(a.nodeVersion)
        return previewCiWrite(dirOf(ctx.directory), template, {
          ...(nv === "18" || nv === "20" || nv === "22" ? { nodeVersion: nv } : {}),
        })
      },
    },
    nightmare_ci_apply: {
      description: "Write restricted CI template to fixed path (requires confirm:true + private-repo check + audit).",
      args: {
        type: "object",
        properties: {
          template: { type: "string", enum: ["node-ci"] },
          nodeVersion: { type: "string", enum: ["18", "20", "22"] },
          confirm: { type: "boolean" }, reason: { type: "string" },
        },
        required: ["template", "confirm"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        bindRepoRoot(root)
        const t = strArg(a.template)
        if (t !== "node-ci") throw new Error("nightmare: CI template not in allowlist (only: node-ci).")
        const template: CiTemplateName = t
        const nv = strArg(a.nodeVersion)
        return applyCiConfig(root, {
          template,
          ...(nv === "18" || nv === "20" || nv === "22" ? { vars: { nodeVersion: nv } } : {}),
          auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
          authToken: getGitTokenFromEnv(), // env-only credential, never argv/disk/log
        })
      },
    },
    // Commit strategy: default builds expose preview only. Autonomous commit exists
    // solely when autoCommit:true AND budget/disabled gates pass.
    nightmare_commit_preview: {
      description: "Show git status+diffstat for approval. Never commits.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => commitPreview(dirOf(ctx.directory)),
    },
    // ---- agents lane: assess + testflight + mirror (verdict/report/summary only, no auto-spawn) ----
    nightmare_assess: createAssesserTool(dualProbe, assesserCfg),
    nightmare_testflight: createTestflightTool((ctxDir) => dirOf(ctxDir)),
    nightmare_mirror: createMirrorTool(
      (sid) => pendingDistill(sid, getPersona(sid)),
      (sid, r) => applyMirrorResult(sid, r),
      mirrorCfg,
    ),
    // ---- run 台账 lane: /run_nightmare 数据台账（start/accept/compare/resume/report 纯数据层，不调模型不起 agent）----
    nightmare_run: createRunNightmareTool({
      fork: (sid) => forkTodoSession(cfg, sid), // 复用既有 todo/usage/配置快照
      probe: (sid) => dualProbeVerdict(cfg, sid), // 复用既有 dualProbe（hard→stop 才阻断）
      revision: (sid) => defaultTodoStore.revision(sid), // 结论 stale 判定
    }),
    // ---- todo lane: fail-closed list; setStatus clearing triggers auto-assess ----
    nightmare_todo_create: {
      description: "Create the session goal list (single active list). Forks usage/todo/config into memory first.",
      args: {
        type: "object",
        properties: { objective: { type: "string" }, items: { type: "array", items: { type: "string" } } },
        required: ["objective"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        // Fork timing: snapshot the PRE-create (possibly empty) state first,
        // so rollback restores what existed before this list — not the new list.
        const preTodo = defaultTodoStore.snapshot(sid)
        const objective = strArg(a.objective)
        const items = Array.isArray(a.items) ? (a.items as unknown[]).filter((t) => typeof t === "string") as string[] : []
        const list = defaultTodoStore.createList(sid, objective, items)
        const fork = forkTodoSession(cfg, sid)
        touchCappedMap(forkBySession, sid, { pipe: fork, todo: preTodo })
        // New list ⇒ prior fix-round accounting is stale.
        fixRoundsBySession.delete(sid)
        // New list ⇒ new revision lineage: prior run conclusions are stale.
        runBySession.delete(sid)
        return { list, forked: true, forkNote: fork.note }
      },
    },
    nightmare_todo_list: {
      description: "Read-only: list session todos with cleared flag.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        return { items: defaultTodoStore.list(sid), cleared: defaultTodoStore.isCleared(sid) }
      },
    },
    nightmare_todo_add: {
      description: "Append one todo item to the session list.",
      args: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
      execute: async (a, ctx) => defaultTodoStore.addItem(sidOf(ctx as { sessionID?: string }), strArg(a.title)),
    },
    nightmare_todo_status: {
      description: "Transition an item (pending→doing→done|skipped; done needs evidence, skipped needs reason). Clearing the list runs auto-assess (conclusion recorded only).",
      args: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string", enum: ["doing", "done", "skipped", "pending"] },
          evidence: { type: "string" },
          reason: { type: "string" },
        },
        required: ["id", "status"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const id = strArg(a.id)
        const next = strArg(a.status)
        if (next !== "doing" && next !== "done" && next !== "skipped" && next !== "pending") {
          throw new Error(`nightmare: illegal todo status "${next.slice(0, 32)}" (doing|done|skipped|pending).`)
        }
        const item = defaultTodoStore.setStatus(sid, id, next, {
          ...(typeof a.evidence === "string" ? { evidence: a.evidence } : {}),
          ...(typeof a.reason === "string" ? { reason: a.reason } : {}),
        })
        const cleared = defaultTodoStore.isCleared(sid)
        if (!cleared) return { item, cleared, assess: null }
        // run 内分流：run 存在且首次 cleared → 标记 assessing 并持久化，结论 needs-assess
        //（模型随后经 nightmare_run compare 填 { match, gaps[] }，管线只搬运 + hard 轨判定；
        // 旧 cleared 结论随 revision 失效，此处不判 pass）。
        const run = runBySession.get(sid)
        if (run && shouldTriggerRunAssess(cleared, run)) {
          const marked = markRunAssessing(run)
          touchCappedMap(runBySession, sid, marked)
          return {
            item,
            cleared,
            run: marked,
            assess: {
              triggered: true,
              verdict: null,
              decision: "needs-assess",
              fixRoundsUsed: getFixRounds(sid),
              stale: isRunConclusionStale(marked, defaultTodoStore.revision(sid)),
              reason:
                `todo cleared at revision ${defaultTodoStore.revision(sid)} — run "${marked.runID}" marked assessing; ` +
                `call nightmare_run compare with { match, gaps[] } for a real verdict (hard-budget gate decides fix/stop); ` +
                `prior cleared conclusions are stale after any mutation, never an acceptance pass.`,
            },
          }
        }
        // 非 run（或 run 已终态/已 assess 且 revision 已漂移）：旧结论失效即丢弃，沿旧自动验收。
        if (run && isRunConclusionStale(run, defaultTodoStore.revision(sid))) {
          runBySession.delete(sid)
        }
        return { item, cleared, assess: autoAssessIfCleared(cfg, assesserCfg, sid) }
      },
    },
    nightmare_todo_close: {
      description: "Close the session goal list (finished or abandoned; mutations rejected afterwards).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const closed = defaultTodoStore.close(sid)
        // List lifecycle ends ⇒ prior fix-round accounting is stale.
        fixRoundsBySession.delete(sid)
        // List lifecycle ends ⇒ run conclusions bound to its revision are stale.
        runBySession.delete(sid)
        return closed
      },
    },
    nightmare_todo_fork: {
      description: "Fork now: snapshot usage/todo/config into memory (overwrites previous fork).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => forkTodoSession(cfg, sidOf(ctx as { sessionID?: string })),
    },
    nightmare_todo_rollback: {
      description: "Roll back: restore todo from the fork (usage counters only move forward; delta is discarded by declaration).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => rollbackTodoSession(sidOf(ctx as { sessionID?: string })),
    },
    // ---- profile lane: persona + preferences (caps refuse with distill hint; before-gate reused, no local budget check) ----
    nightmare_persona_get: {
      description: "Read persona (session override else global).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => getPersona(sidOf(ctx as { sessionID?: string })),
    },
    nightmare_persona_set: {
      description: "Overwrite persona for this session (over-limit refused with distill hint, never truncated).",
      args: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      execute: async (a, ctx) => setPersona(strArg(a.text), sidOf(ctx as { sessionID?: string })),
    },
    nightmare_prefs_get: {
      description: "Read merged preferences (global + session overlay, session keys win).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => getPrefs(sidOf(ctx as { sessionID?: string })),
    },
    nightmare_prefs_append: {
      description: "Set one preference key for this session (over-limit refused with distill hint).",
      args: {
        type: "object",
        properties: { key: { type: "string" }, value: { type: "string" } },
        required: ["key", "value"],
      },
      execute: async (a, ctx) => appendPref(strArg(a.key), strArg(a.value), sidOf(ctx as { sessionID?: string })),
    },
    nightmare_prefs_merge: {
      description: "Batch merge preferences for this session (per-key dedup, last wins; over-limit refused).",
      args: {
        type: "object",
        properties: { entries: { type: "object" } },
        required: ["entries"],
      },
      execute: async (a, ctx) =>
        mergePrefs((a.entries ?? {}) as Record<string, string>, sidOf(ctx as { sessionID?: string })),
    },
    nightmare_profile_distill: {
      description: "Profile distill: op=collect buffers an excerpt; op=pending returns excerpts+profile for model summary; op=clear drops the buffer after merge.",
      args: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["collect", "pending", "clear"] },
          text: { type: "string" },
        },
        required: ["op"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const op = strArg(a.op)
        if (op === "collect") return { stored: recordExcerpt(sid, strArg(a.text)) }
        if (op === "clear") return { cleared: clearExcerpts(sid) }
        if (op === "pending") return pendingDistill(sid, getPersona(sid))
        // Persona prompt-build helper (model does the summarizing):
        return buildPersonaDistillInput(getPersona(sid), strArg(a.text), sid)
      },
    },
  }
  // ---- 时钟 lane（接线见 docs/CLOCK.md §3；门控复用既有 disabledTools/budget，不另起；写操作走全局 before 门）----
  Object.assign(tools, createClockTools())
  // run 台账持久化：nightmare_run 为无状态 args 进出，返回的 run 回写 runBySession
  // （≤50 LRU），供 nightmare_todo_status 清空分流读取。
  {
    const innerRunExecute = tools.nightmare_run.execute.bind(tools.nightmare_run)
    tools.nightmare_run.execute = async (a, ctx) => {
      const out = (await innerRunExecute(a, ctx)) as { run?: RunRecord }
      const sid = sidOf(ctx as { sessionID?: string })
      if (out && out.run && typeof out.run.runID === "string") {
        touchCappedMap(runBySession, sid, out.run)
      }
      return out
    }
  }

  if (cfg.autoCommit) {
    tools.nightmare_commit = {
      description: "Commit staged changes only (never add -A). Requires private-repo check. Gated by budget + disabledTools.",
      args: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
      execute: async (a, ctx) => {
        // H-7: staged-only, no `git add -A`. No local budget check: the
        // before-gate already refuses hard-killed sessions (incl. commit).
        if (isDisabled(cfg, "nightmare_commit")) throw new Error(disabledMessage("nightmare_commit"))
        const msg = strArg(a.message).trim()
        if (!msg) throw new Error("nightmare: empty commit message refused.")
        if (!COMMIT_MSG_RE.test(msg)) throw new Error("nightmare: commit message contains unsafe characters.")
        const root = dirOf(ctx.directory)
        await assertPrivateRepo(root)
        const staged = await runGit(["diff", "--cached", "--name-only", "--"], root)
        if (!staged.trim()) throw new Error("nightmare: nothing staged — stage explicit files first (never add -A).")
        if (/\.env(\.|$)|secrets?|credentials?|\.pem$|\.key$/im.test(staged)) {
          throw new Error("nightmare: staged files look secret-bearing — commit refused.")
        }
        return runGit(["commit", "-m", msg, "--"], root)
      },
    }
  }

  const onEvent = async ({ event }: { event: { type: string; properties?: Record<string, unknown> } }) => {
      const p = event.properties ?? {}
      const toolName = strArg(p.tool ?? p.name)
      if (event.type === "tool.execute.before") {
        const sessionID = strArg(p.sessionID, "default")
        // 0) Destructive-command denylist FIRST — enforced in both
        // sandbox and full modes; full CANNOT bypass. Payload-based only.
        const denyReason = matchDenyReason(extractCommandText(p as Record<string, unknown>))
        if (denyReason) {
          throw new Error(deniedMessage(denyReason))
        }
        // Dual-track: killed sessions refused first (incl. commit).
        assertNotKilled(sessionID)
        const hard = checkHard(cfg.budget.hard, sessionID)
        if (hard.exceeded) {
          throw new Error(hard.text)
        }
        const soft = checkSoft(cfg.budget.soft, sessionID)
        if (soft.exceeded) {
          console.warn(soft.text) // reference only — never throws
        }
        if (toolName && isDisabled(cfg, toolName)) throw new Error(disabledMessage(toolName))
        // 1) Sandbox advisory (sandbox only; full = silent pass on ordinary
        // tools). Reference only — never throws; host sandbox stays authoritative.
        if (toolName && cfg.permissions.mode !== "full" && !toolName.startsWith("nightmare_")) {
          console.warn(`nightmare: sandbox mode — external tool "${toolName}" passes with advisory review only (denylist still enforced; host sandbox remains authoritative).`)
        }
        // Context self-judgment near thresholds (ratio supplied by host when available)
        const ratio = Number(p.contextRatio ?? p.contextUsage ?? NaN)
        if (Number.isFinite(ratio)) {
          const v = checkContext(cfg, ratio)
          if (v === "force") {
            try {
              const note = await maybeCompact(host, cfg, sessionID)
              if (note.compacted) incCompact(sessionID) // success-only counting
              console.warn(note.text)
            } catch (e) { console.warn((e as Error).message) /* no incCompact on failure */ }
          } else if (v === "warn") {
            console.warn(`nightmare: context ${(ratio * 100).toFixed(0)}% ≥ warnAt — consider narrowing scope.`)
          }
        }
      }
      if (event.type === "tool.execute.after") {
        const sessionID = strArg(p.sessionID, "default")
        const found = extractUsageFromEvent(p as Record<string, unknown>)
        recordUsage(sessionID, found.tokens, found.usd)
        // Honest labeling: estimated/unknown values are "~approx", never exact.
        // A placeholder 0 with unknown=true must not be read as "used 0".
        if (found.unknown) {
          console.warn(`nightmare: usage for session "${sessionID}" has no host token field — recorded 0 as unknown placeholder (~approx, not exact).`)
        } else if (found.estimated) {
          console.warn(`nightmare: usage for session "${sessionID}" estimated ~${found.tokens} tokens (len/4 heuristic, ~approx).`)
        }
        // Arm the sticky kill marker so the next before-gate refuses directly.
        const hard = checkHard(cfg.budget.hard, sessionID)
        if (hard.exceeded) {
          console.warn(hard.text)
        }
        // Profile auto-collect: buffer tool result text as a distill excerpt.
        // Best-effort only — failures/over-limit never throw. Profile tools'
        // own outputs are skipped (feedback loop guard).
        if (cfg.profileAutoCollect && !toolName.startsWith("nightmare_persona") &&
            !toolName.startsWith("nightmare_prefs") && !toolName.startsWith("nightmare_profile")) {
          try {
            if ((p as Record<string, unknown>).error == null &&
                (p as Record<string, unknown>).success !== false) {
              const out = (p as Record<string, unknown>).output ??
                (p as Record<string, unknown>).result ??
                (p as Record<string, unknown>).text ??
                (p as Record<string, unknown>).content
              if (typeof out === "string" && out.trim()) recordExcerpt(sessionID, out)
            }
          } catch { /* auto-collect must never break the after-gate */ }
        }
      }
  }

  return { tools, onEvent }
}

function asRecord(v: unknown): Record<string, unknown> {
  return (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>
}

function safeJson(v: unknown, cap = 8192): string {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v)
    return (s ?? "").slice(0, cap)
  } catch { return "" }
}

function toToolResult(out: unknown): { content: string } {
  if (typeof out === "string") return { content: out }
  if (out && typeof out === "object" && ("content" in out || "output" in out)) {
    const r = out as { content?: unknown; output?: unknown }
    if (typeof r.content === "string") return { content: r.content }
    return { content: safeJson(r.content ?? r.output) }
  }
  return { content: safeJson(out) }
}

export default Plugin.define({
  id: "opencode-nightmare",
  async setup(ctx) {
    const instanceDir = ctx.location.directory
    const built = await buildNightmare(ctx, instanceDir)
    await ctx.tool.transform((editor) => {
      for (const [name, def] of Object.entries(built.tools)) {
        editor.add({
          name,
          description: def.description,
          input: def.args,
          execute: async (input, context) => toToolResult(
            await def.execute(asRecord(input), { directory: instanceDir, sessionID: context.sessionID }),
          ),
        })
      }
    })
    await ctx.tool.hook("execute.before", (event) =>
      built.onEvent({
        event: {
          type: "tool.execute.before",
          properties: { tool: event.tool, name: event.tool, sessionID: event.sessionID, ...asRecord(event.input) },
        },
      }),
    )
    await ctx.tool.hook("execute.after", (event) => {
      const outText = event.status === "completed"
        ? safeJson((event.result as { content?: unknown }).content ?? event.result)
        : safeJson((event.error as { message?: unknown }).message ?? event.error)
      return built.onEvent({
        event: {
          type: "tool.execute.after",
          properties: { tool: event.tool, name: event.tool, sessionID: event.sessionID, output: outText, result: outText, input: safeJson(event.input) },
        },
      })
    })
  },
})

export { buildNightmare }
