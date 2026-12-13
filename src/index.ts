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
import * as os from "node:os"
import {
  extractUsageFromEvent,
  recordUsage,
  incCompact,
  getCompactCount,
  estimateTokens,
  recordHostUsage,
  getHostUsage,
  getAuthoritativeUsage,
  getSubtreeUsage,
  setSubtreeUsage,
  resetUsage,
  setUsageBaseline,
  aggregateModelUsage,
} from "./usage.js"
import type { ModelUsageLine } from "./usage.js"
import { injectAgentsSection } from "./agents-injection.js"
import type { AgentSummary } from "./agents-injection.js"
import { subtreeUsage } from "./subtree-usage.js"
import type { SessionUsageLike } from "./subtree-usage.js"
import { createLiveQuota, providersFromConfig } from "./quota-live.js"
import type { LiveQuotaReader } from "./quota-live.js"
import {
  clampDualBudget,
  checkSoft,
  checkHard,
  assertNotKilled,
  clearKilled,
  DEFAULT_SOFT,
  DEFAULT_HARD,
} from "./budget.js"
import type { BudgetTrack } from "./budget.js"
import { loadSessionState, patchSessionState, sessionStatePath } from "./session-state.js"
import { defaultTodoStore, asLegacyTodoStore } from "./todo.js"
import type { TodoSnapshot as TodoForkSnapshot } from "./todo.js"
import {
  createAssesserTool,
  resolveAssesserConfig,
  shouldTriggerAssess,
  assess,
  clampFixRounds,
} from "./agents/assesser.js"
import type { AssesserVerdict, AssesserConfig } from "./agents/assesser.js"
import { createTestflightTool } from "./agents/testflight.js"
import { createMirrorTool, resolveMirrorConfig, applyMirrorResult } from "./agents/mirror.js"
import type { MirrorTarget, MirrorResultInput } from "./agents/mirror.js"
import {
  NIGHTMARE_RPC,
  MAX_SUBAGENT_CONCURRENCY,
  validateSettingsPatch,
  buildStatusSnapshot,
  clockSet,
  clockClear,
  isMirrorRunning,
  runMirrorNow,
} from "./settings-rpc.js"
import {
  forkSession,
  restoreFork,
  decideAfterAssess,
  createRunNightmareTool,
  shouldTriggerRunAssess,
  markRunAssessing,
  isRunBindingStale,
  buildAcceptPrompt,
  openRun,
  MAX_FIX_ROUNDS,
} from "./agents/pipeline.js"
import type { SessionFork, RestorePlan, RunRecord, RunTodoState } from "./agents/pipeline.js"
import { createClockTools } from "./clock.js"
import {
  createForkConfirmTracker,
  forgetForkConfirm,
  requestForkConfirmation,
  resolveForkConfirm,
  applyForkConfirmReply,
  applyForkConfirmCancel,
  takeForkConfirmFallback,
  requireForkConfirm,
  FORK_CONFIRM_FALLBACK_PROMPT,
} from "./fork-confirm.js"
import type { ForkConfirmFormPort } from "./fork-confirm.js"
import { buildForkView } from "./fork-view.js"
import type { ForkView } from "./fork-view.js"
import { createSidebarTool } from "./omo.js"
import { createQuotaTool, liveQuotaReport, readQuotaState, redactQuotaText, resolveQuotaStateDir } from "./quota.js"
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
import { getPersona, setPersona, buildPersonaDistillInput, MAX_PERSONA_CHARS, onGlobalPersonaChange } from "./persona.js"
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
  /**
   * 验收返工最多轮次（用户可配，0..10；0 = 有缺陷也不返工，直接如实停止）。
   * 未设置时走 NIGHTMARE_MAX_FIX_ROUNDS 环境变量，再退默认 2。
   */
  maxFixRounds?: number
  /** 工具结果文本自动记入偏好片段缓冲（默认 true；失败/超限不抛，静默跳过）。 */
  profileAutoCollect: boolean
  /**
   * 自动模式（默认 true）：新会话自动建 run 台账，并在该会话首条用户消息末尾
   * 注入一次接收提示。只对 root 会话生效（子会话有 parentID 一律跳过）。
   * 关闭：配置 `"autoRun": false` 或 `NIGHTMARE_AUTO_RUN=0`。
   */
  autoRun: boolean
  /**
   * fork 前是否先让用户确认（默认 true）。开启时 `session.created` 只创建一次
   * 布尔表单（key `fork`），用户答 `true` 后才建 run 台账；拒绝/取消不 fork。
   * 手动路径 `nightmare_run start` / `nightmare_todo_fork` 也要求 `confirm: true`。
   * 关闭：配置 `"forkConfirm": false` 或 `NIGHTMARE_FORK_CONFIRM=0/false/no/off`。
   */
  forkConfirm: boolean
  /**
   * 子代理并发上限（同时运行数，1..5；总量不封顶，可分批继续开）。
   * 通过 orchestrator system prompt 注入生效。
   */
  subagentConcurrency: number
  /** 画像总结默认目标（默认 both；未设置时走 NIGHTMARE_MIRROR_TARGET 环境变量）。 */
  mirror?: {
    target?: MirrorTarget
    /** "providerID/modelID"：Mirror 专用模型；null/缺省 = 继承会话模型。 */
    model?: string | null
  }
  /**
   * 全局人格（所有会话共享，重启后仍生效）。启动时写入 persona 全局层；
   * 由 `nightmare_persona_set(scope:"global")` 或 Mirror 回写并持久化。
   */
  persona?: string
  /**
   * 只注入 orchestrator agent 的 system prompt 的人设提示词（默认 ""）。
   * 通过 `session.hook("context")` 在出站请求前追加，不改历史、不影响其他 agent。
   */
  orchestratorPersona: string
  /**
   * 用宿主实时 agent 注册表生成 `<Agents>` 段，并替换 OMO 硬编码的子代理清单
   * （默认 true）。关掉后 nightmare 不再触碰该段，OMO 原文保留。
   */
  agentsInjection: boolean
  /**
   * 读取 provider `GET {baseURL}/usage` 显示余额/配额（默认 true）。
   * 失败/无字段如实标注 unavailable，不补零、不伪造。
   */
  quotaLive: boolean
}

export const DEFAULT_CONFIG: NightmareConfig = {
  budget: { soft: { ...DEFAULT_SOFT }, hard: { ...DEFAULT_HARD } },
  context: { warnAt: 0.7, forceAt: 0.9, action: "ask" },
  disabledTools: ["question"],
  permissions: { mode: "sandbox" },
  autoCommit: false,
  profileAutoCollect: false,
  autoRun: true,
  forkConfirm: true,
  subagentConcurrency: MAX_SUBAGENT_CONCURRENCY,
  maxFixRounds: MAX_FIX_ROUNDS,
  orchestratorPersona: "",
  agentsInjection: true,
  quotaLive: true,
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
  if (process.env.NIGHTMARE_AUTO_RUN !== undefined) {
    const v = process.env.NIGHTMARE_AUTO_RUN.trim().toLowerCase()
    cfg.autoRun = !(v === "0" || v === "false" || v === "no" || v === "off")
  }
  if (process.env.NIGHTMARE_FORK_CONFIRM !== undefined) {
    cfg.forkConfirm = resolveForkConfirm(cfg.forkConfirm, process.env.NIGHTMARE_FORK_CONFIRM)
  }
  if (explicit) deepMerge(cfg, explicit)
  // fork confirmation is fail-closed: only an explicit boolean false turns it
  // off; junk in the config file keeps the safe default (ask first).
  if (typeof cfg.forkConfirm !== "boolean") cfg.forkConfirm = true
  // Concurrent subagent cap: integer 1..5; invalid/missing → default (hard cap).
  {
    const n = typeof cfg.subagentConcurrency === "number" ? cfg.subagentConcurrency : Number(cfg.subagentConcurrency)
    cfg.subagentConcurrency =
      Number.isInteger(n) && n >= 1 && n <= MAX_SUBAGENT_CONCURRENCY ? n : MAX_SUBAGENT_CONCURRENCY
  }
  // Assesser rework ceiling: integer 0..MAX_FIX_ROUNDS_CAP; invalid/missing → default.
  if (cfg.maxFixRounds !== undefined) {
    cfg.maxFixRounds = clampFixRounds(cfg.maxFixRounds, MAX_FIX_ROUNDS)
  }
  // refuse invalid values instead of injecting garbage or truncating text).
  const mirrorModelRaw = cfg.mirror?.model
  if (mirrorModelRaw !== undefined && mirrorModelRaw !== null) {
    const m = typeof mirrorModelRaw === "string" ? mirrorModelRaw.trim() : ""
    if (!m) {
      cfg.mirror = { ...(cfg.mirror ?? {}), model: null }
    } else if (m.length > 200 || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/.test(m)) {
      console.warn(`nightmare: mirror.model "${String(mirrorModelRaw).slice(0, 60)}" is not "providerID/modelID" — ignored (inherit session model).`)
      cfg.mirror = { ...(cfg.mirror ?? {}), model: null }
    } else {
      cfg.mirror = { ...(cfg.mirror ?? {}), model: m }
    }
  }
  if (typeof cfg.orchestratorPersona !== "string") {
    cfg.orchestratorPersona = ""
  } else if (cfg.orchestratorPersona.length > 4000) {
    console.warn("nightmare: orchestratorPersona exceeds 4000 chars — refused (never truncated); persona injection disabled until fixed.")
    cfg.orchestratorPersona = ""
  }
  // Feature switches: only an explicit `false` disables them (missing/invalid
  // stays on, so an old config keeps the documented default).
  cfg.agentsInjection = cfg.agentsInjection !== false
  cfg.quotaLive = cfg.quotaLive !== false
  // Global shared persona (seeded into the persona layer at startup).
  if (typeof cfg.persona !== "string") {
    cfg.persona = ""
  } else if (cfg.persona.length > MAX_PERSONA_CHARS) {
    console.warn("nightmare: persona exceeds 10k chars — ignored (never truncated); distill it first.")
    cfg.persona = ""
  }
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

// ---------------------------------------------------------------- settings persistence
//
// settings.set used to mutate only the in-memory cfg, so every reconnect
// (process restart → loadConfig) restored factory defaults. Persist the changed
// subset to the same file loadConfig reads (NIGHTMARE_CONFIG, else cwd file),
// preserving unknown keys and never dumping resolved defaults over the file.

/** Same precedence as loadConfig: NIGHTMARE_CONFIG, else <cwd>/nightmare.config.json. */
export function configFilePath(): string {
  const explicit = process.env.NIGHTMARE_CONFIG?.trim()
  return explicit ? path.resolve(explicit) : path.join(process.cwd(), "nightmare.config.json")
}

let configWriteChain: Promise<unknown> = Promise.resolve()

/** Merge a patch into the config file (serialized, unknown keys preserved). Returns the path. */
export function persistConfigPatch(patch: Record<string, unknown>): Promise<{ path: string }> {
  const file = configFilePath()
  const task = async (): Promise<{ path: string }> => {
    let current: Record<string, unknown> = {}
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8"))
      if (raw && typeof raw === "object" && !Array.isArray(raw)) current = raw as Record<string, unknown>
    } catch {
      current = {} // missing/unreadable → start a fresh file
    }
    const merged: Record<string, any> = JSON.parse(JSON.stringify(current))
    deepMerge(merged, patch)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(merged, null, 2) + "\n", "utf8")
    return { path: file }
  }
  const run = configWriteChain.then(task, task)
  configWriteChain = run.catch(() => undefined)
  return run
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

type HostDomain = { list?: (a?: unknown) => Promise<unknown> } | undefined

function pickDomain(host: unknown, name: "agent" | "session"): HostDomain {
  const h = host as Record<string, { list?: (a?: unknown) => Promise<unknown> } | undefined> & {
    client?: Record<string, { list?: (a?: unknown) => Promise<unknown> } | undefined>
  }
  return (h?.[name] ?? h?.client?.[name]) as HostDomain
}

/**
 * Read the host's live agent registry as plain summaries.
 * Falls back to [] (no injection) when the API is missing — never guesses.
 */
export async function listHostAgents(host: unknown): Promise<AgentSummary[]> {
  const domain = pickDomain(host, "agent")
  const fn = domain?.list
  if (typeof fn !== "function") return []
  try {
    const raw = await fn.call(domain)
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray((raw as { data?: unknown[] } | null)?.data)
        ? ((raw as { data: unknown[] }).data)
        : []
    const out: AgentSummary[] = []
    for (const item of list) {
      if (!item || typeof item !== "object") continue
      const rec = item as Record<string, unknown>
      const name = typeof rec.name === "string" && rec.name ? rec.name : typeof rec.id === "string" ? rec.id : ""
      if (!name) continue
      out.push({
        name,
        description: typeof rec.description === "string" ? rec.description : undefined,
        mode: typeof rec.mode === "string" ? rec.mode : undefined,
        hidden: rec.hidden === true,
      })
    }
    return out
  } catch {
    return []
  }
}

/** Read the host session tree as plain rows (id/parentID/tokens/cost). */
export async function listHostSessions(host: unknown): Promise<SessionUsageLike[]> {
  const domain = pickDomain(host, "session")
  const fn = domain?.list
  if (typeof fn !== "function") return []
  let raw: unknown
  try {
    raw = await fn.call(domain, { limit: 500 })
  } catch {
    try {
      raw = await fn.call(domain)
    } catch {
      return []
    }
  }
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { data?: unknown[] } | null)?.data)
      ? ((raw as { data: unknown[] }).data)
      : []
  const out: SessionUsageLike[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== "string" || !rec.id) continue
    const fork = isRecord(rec.fork) ? rec.fork : null
    out.push({
      id: rec.id,
      parentID: typeof rec.parentID === "string" ? rec.parentID : null,
      tokens: (rec.tokens as SessionUsageLike["tokens"]) ?? null,
      cost: typeof rec.cost === "number" ? rec.cost : null,
      title: typeof rec.title === "string" ? rec.title : undefined,
      forkSessionID: fork && typeof fork.sessionID === "string" ? fork.sessionID : null,
    })
  }
  return out
}

/**
 * Resolve provider targets for the live quota probe from the host config.
 * First readable file wins: NIGHTMARE_OPENCODE_CONFIG, XDG config,
 * ~/.config, then project-level files.
 */
export async function readOpencodeProviderTargets(): Promise<ReturnType<typeof providersFromConfig>> {
  const candidates: string[] = []
  const explicit = process.env.NIGHTMARE_OPENCODE_CONFIG?.trim()
  if (explicit) candidates.push(path.resolve(explicit))
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) candidates.push(path.join(path.resolve(xdg), "opencode", "opencode.json"))
  candidates.push(path.join(os.homedir(), ".config", "opencode", "opencode.json"))
  candidates.push(path.join(process.cwd(), "opencode.json"))
  candidates.push(path.join(process.cwd(), ".opencode", "opencode.json"))
  for (const file of candidates) {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(file, "utf8"))
      return providersFromConfig(raw)
    } catch {
      /* try the next candidate */
    }
  }
  return []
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

/**
 * Collect command-like text from a before-gate payload (capped, read-only).
 *
 * Scope guard: file-writing tools carry arbitrary CONTENT (docs/code that may
 * legitimately quote a dangerous command). Scanning that content produced
 * false positives (writing a doc that quotes a root-delete command was
 * refused). So:
 * - `command` / `cmd` / `script` are always scanned (any tool);
 * - the generic fields + whole-payload fallback are scanned only for
 *   command-shaped tool names (or an unknown name), never for nightmare_* tools.
 */
const SHELLISH_TOOL_RE = /(^|[._-])(bash|shell|sh|zsh|exec|execute|command|cmd|terminal|console|run|spawn|process|subprocess)([._-]|$)/i

export function extractCommandText(p: Record<string, unknown>, toolName?: string): string {
  const name = typeof toolName === "string" ? toolName.trim() : ""
  const parts: string[] = []
  for (const k of ["command", "cmd", "script"]) {
    const v = (p as Record<string, unknown>)[k]
    if (typeof v === "string" && v) parts.push(v)
    else if (v && typeof v === "object") {
      try { parts.push(JSON.stringify(v)) } catch { /* ignore */ }
    }
  }
  const shellish = !name || SHELLISH_TOOL_RE.test(name)
  if (shellish && !name.startsWith("nightmare_")) {
    for (const k of ["input", "args", "text", "toolInput", "params"]) {
      const v = (p as Record<string, unknown>)[k]
      if (typeof v === "string" && v) parts.push(v)
      else if (v && typeof v === "object") {
        try { parts.push(JSON.stringify(v)) } catch { /* ignore */ }
      }
    }
    // Fallback: whole payload (covers host-native bash/exec shapes we do not enumerate).
    try { parts.push(JSON.stringify(p)) } catch { /* ignore */ }
  }
  return parts.join("\n").slice(0, 8_192)
}

export function matchDenyReason(text: string): string | null {
  for (const d of PERMISSIONS_DENYLIST) {
    d.pattern.lastIndex = 0
    if (d.pattern.test(text)) return `${d.id}: ${d.why}`
  }
  // Semantic rm check: catches variants the regexes miss (quoted/braced $HOME,
  // trailing "~/", split -r -f). Token-level, so it cannot be dodged by
  // reordering flags or adding quotes.
  if (rmTargetsRootOrHome(text)) return "rm-rf-root: rm -rf on / or ~ ($HOME)"
  return null
}

const RM_FLAG_RECURSIVE = /^--recursive$|^-[A-Za-z]*[rR][A-Za-z]*$/
const RM_FLAG_FORCE = /^--force$|^-[A-Za-z]*f[A-Za-z]*$/

function normalizeRmTarget(token: string): string {
  return token
    .replace(/["']/g, "")
    .replace(/\\/g, "")
    .replace(/\/+/g, "/")
    .replace(/\/\.(?=\/|$)/g, "")
}

function isRootOrHomeTarget(token: string): boolean {
  const t = normalizeRmTarget(token)
  return (
    t === "/" || t === "/*" || t === "~" || t === "~/" ||
    t === "$HOME" || t === "$HOME/" || t === "${HOME}" || t === "${HOME}/"
  )
}

/** True when any `rm` invocation has recursive+force and targets / or the home root. */
function rmTargetsRootOrHome(text: string): boolean {
  const re = /\brm\b([^;|&\n]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const tokens = m[1].trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    let recursive = false
    let force = false
    let flagsEnded = false
    const targets: string[] = []
    for (const raw of tokens) {
      const t = raw.replace(/^["']+|["']+$/g, "")
      if (!flagsEnded && t === "--") { flagsEnded = true; continue }
      if (!flagsEnded && t.startsWith("-") && t !== "-") {
        if (RM_FLAG_RECURSIVE.test(t)) recursive = true
        if (RM_FLAG_FORCE.test(t)) force = true
      } else {
        targets.push(t)
      }
    }
    if (recursive && force && targets.some(isRootOrHomeTarget)) return true
  }
  return false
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
/**
 * Sessions whose user explicitly agreed to fork (form yes / manual confirm:true).
 * Implicit forks (`nightmare_todo_create`'s pre-create snapshot) only run for
 * these; a subagent or an unconfirmed session gets no silent snapshot.
 */
const forkConfirmedSessions = new Map<string, true>()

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

// ---- per-session plugin switch (in-memory, ≤50 sessions) ------------------
// Disabled = the plugin stops acting on that session: budget/context/disabledTools
// gates are skipped (the destructive-command DENYLIST is still enforced), Mirror
// and profile auto-collect are off, auto-run is off, and every nightmare_* tool
// except nightmare_session_control is refused.
const sessionDisabled = new Set<string>()
/** True while buildNightmare restores persisted state; suppress write-back. */
let sessionStateRestoring = false

export function isSessionDisabled(sessionID: string): boolean {
  return sessionDisabled.has(sessionID || "default")
}

export function setSessionDisabled(sessionID: string, disabled: boolean): boolean {
  const sid = sessionID || "default"
  if (!disabled) {
    const changed = sessionDisabled.delete(sid)
    if (changed && !sessionStateRestoring) patchSessionState(sid, { disabled: false })
    return false
  }
  const changed = !sessionDisabled.has(sid)
  sessionDisabled.delete(sid)
  sessionDisabled.add(sid)
  while (sessionDisabled.size > 50) {
    const oldest = sessionDisabled.values().next().value as string | undefined
    if (oldest === undefined) break
    sessionDisabled.delete(oldest)
  }
  if (changed && !sessionStateRestoring) patchSessionState(sid, { disabled: true })
  return true
}

// ---- auto mode: one run ledger per new root session ----------------------
// session.created → requestAutoRunFork (ask first when forkConfirm is on);
// form.replied(fork:true) → beginAutoRun; first user prompt → takeAutoRunPrompt
// (inject once). Child sessions (parentID) are never auto-started.
const autoRunPending = new Set<string>()
/** Pending fork-confirmation forms/fallback marks (in-memory, ≤50 each). */
const forkConfirmTracker = createForkConfirmTracker()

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
  // Global persona is all-session shared and must survive reconnects: seed it
  // from config, then persist any later global write (tool or Mirror) back.
  setPersona(cfg.persona ?? "")
  onGlobalPersonaChange((text) => { void persistConfigPatch({ persona: text }).catch(() => undefined) })
  const dirOf = (ctxDir?: string) =>
    ctxDir ?? (host as { directory?: string })?.directory ?? instanceDir ?? process.cwd()
  // Assesser config: explicit NightmareConfig value wins; otherwise env/default
  // via resolveAssesserConfig (NIGHTMARE_REFINE_AFTER_ACCEPT / NIGHTMARE_MAX_FIX_ROUNDS).
  const assesserCfg = resolveAssesserConfig({
    ...(cfg.refineAfterAccept === undefined ? {} : { refineAfterAccept: cfg.refineAfterAccept }),
    ...(cfg.maxFixRounds === undefined ? {} : { maxFixRounds: cfg.maxFixRounds }),
  })
  // Mirror config: explicit NightmareConfig value wins; otherwise env/default
  // via resolveMirrorConfig (NIGHTMARE_MIRROR_TARGET).
  const mirrorTarget = cfg.mirror?.target
  const mirrorCfg = resolveMirrorConfig(
    mirrorTarget === "persona" || mirrorTarget === "prefs" || mirrorTarget === "both"
      ? { defaultTarget: mirrorTarget }
      : undefined,
  )
  // ---- live quota (provider /usage) --------------------------------------
  // Lazy: nothing is fetched until a reader (RPC/sidebar) asks. TTL 60s; the
  // cache lives next to the session state so a restart keeps the last snapshot.
  const liveQuota: LiveQuotaReader = createLiveQuota({
    cacheFile: path.join(path.dirname(sessionStatePath()), "quota-live.json"),
  })
  const quotaTargetsLoaded = { at: 0 }
  const refreshQuotaTargets = (force = false): void => {
    if (Date.now() - quotaTargetsLoaded.at < 60_000 && !force) return
    quotaTargetsLoaded.at = Date.now()
    if (cfg.quotaLive === false) {
      liveQuota.setTargets([])
      return
    }
    void readOpencodeProviderTargets()
      .then((targets) => liveQuota.setTargets(targets))
      .catch(() => { /* no readable opencode.json → nothing to probe */ })
  }
  refreshQuotaTargets(true)

  // ---- live agent registry (delegation targets) --------------------------
  // The OMO prompt ships a hard-coded <Agents> list; we replace it with what
  // the host actually exposes right now. Cached for 60s (registry is stable
  // within a turn, and agent.list() is a real RPC).
  let agentCache: { at: number; list: AgentSummary[] } | null = null
  const hostAgents = async (): Promise<AgentSummary[]> => {
    if (agentCache && Date.now() - agentCache.at < 60_000) return agentCache.list
    const list = await listHostAgents(host)
    agentCache = { at: Date.now(), list }
    return list
  }

  // ---- delegated child-session usage ------------------------------------
  // A subagent is its own session, so the parent's host snapshot never counts
  // it. Sum the subtree and hand it to usage.ts, where the budget gate reads
  // it. Throttled: one session.list per 15s per session unless forced.
  const subtreeSyncedAt = new Map<string, number>()
  const syncSubtreeUsage = async (sessionID: string, force = false): Promise<void> => {
    const sid = sessionID || "default"
    // A subagent session has no descendants of its own: walking the tree for
    // it is pure overhead on every tool call inside the child.
    if (subagentSessions.has(sid)) return
    const last = subtreeSyncedAt.get(sid) ?? 0
    if (!force && Date.now() - last < 15_000) return
    subtreeSyncedAt.set(sid, Date.now())
    const sessions = await listHostSessions(host)
    // A limited host page may omit this root. That is not evidence of zero spend.
    if (!sessions.some((s) => s.id === sid)) return
    const totals = subtreeUsage(sid, sessions, { includeRoot: false })
    setSubtreeUsage(sid, totals.tokens, totals.usd)
  }
  // ---- settings scopes ---------------------------------------------------
  // Global config (cfg) is the persisted default every new session inherits.
  // In-session edits are an in-memory overlay for that session only: they
  // never touch cfg or the config file, so they cannot leak into new sessions.
  type SessionSettings = {
    permissionsMode?: PermissionMode
    budget?: NightmareConfig["budget"]
    context?: NightmareConfig["context"]
    disabledTools?: string[]
    mirrorTarget?: MirrorTarget
    mirrorModel?: string | null
    orchestratorPersona?: string
    subagentConcurrency?: number
    refineAfterAccept?: boolean
    maxFixRounds?: number
  }
  const sessionSettings = new Map<string, SessionSettings>()
  const MAX_SESSION_SETTINGS = 100
  const rememberSessionSettings = (sid: string, next: SessionSettings): void => {
    // Refresh LRU position; cap so a long-lived server cannot grow unbounded.
    sessionSettings.delete(sid)
    sessionSettings.set(sid, next)
    while (sessionSettings.size > MAX_SESSION_SETTINGS) {
      const oldest = sessionSettings.values().next().value
      if (oldest === undefined) break
      for (const [key, value] of sessionSettings) {
        if (value === oldest) { sessionSettings.delete(key); break }
      }
    }
    // Per-session settings survive a reconnect; new sessions still have no
    // entry here and therefore keep inheriting the global defaults.
    if (!sessionStateRestoring) {
      patchSessionState(sid, { settings: next as Record<string, unknown> })
    }
  }
  // Restore persisted session state BEFORE any gate/status read. Disabled is
  // restored through the normal setter (write-back suppressed) so the same
  // 50-session cap applies; settings/baselines are plain maps.
  {
    const persisted = loadSessionState()
    sessionStateRestoring = true
    try {
      for (const [sid, rec] of Object.entries(persisted.sessions)) {
        if (!sid || !rec || typeof rec !== "object") continue
        if (rec.settings && typeof rec.settings === "object" && !Array.isArray(rec.settings)) {
          rememberSessionSettings(sid, rec.settings as SessionSettings)
        }
        if (rec.disabled === true) setSessionDisabled(sid, true)
        if (rec.usageBaseline) {
          setUsageBaseline(
            sid,
            rec.usageBaseline.tokens,
            rec.usageBaseline.usd,
            rec.usageBaseline.subtreeTokens ?? 0,
            rec.usageBaseline.subtreeUsd ?? 0,
          )
        }
      }
    } finally {
      sessionStateRestoring = false
    }
  }
  /** Effective config for one session: global cfg overlaid with session edits. */
  const effectiveCfg = (sessionID: string): NightmareConfig => {
    const o = sessionSettings.get(sessionID || "default")
    if (!o) return cfg
    const mirror = { ...(cfg.mirror ?? {}) }
    if (o.mirrorTarget !== undefined) mirror.target = o.mirrorTarget
    if (o.mirrorModel !== undefined) mirror.model = o.mirrorModel
    return {
      ...cfg,
      permissions: o.permissionsMode ? { mode: o.permissionsMode } : cfg.permissions,
      refineAfterAccept: o.refineAfterAccept ?? cfg.refineAfterAccept,
      budget: o.budget ?? cfg.budget,
      context: o.context ?? cfg.context,
      disabledTools: o.disabledTools ?? cfg.disabledTools,
      mirror,
      orchestratorPersona: o.orchestratorPersona ?? cfg.orchestratorPersona,
      subagentConcurrency: o.subagentConcurrency ?? cfg.subagentConcurrency,
      maxFixRounds: o.maxFixRounds ?? cfg.maxFixRounds,
    }
  }
  /** Session override → cfg.mirror.target → env/default (mirrorCfg). */
  const effectiveMirrorTarget = (sessionID: string): MirrorTarget => {
    const o = sessionSettings.get(sessionID || "default")
    if (o?.mirrorTarget) return o.mirrorTarget
    const t = cfg.mirror?.target
    if (t === "persona" || t === "prefs" || t === "both") return t
    return mirrorCfg.defaultTarget
  }
  // Dual-track probe for the Assesser: hard-exceeded → "stop",
  // soft-exceeded → "warn", else "ok" (only "ok" counts as budget-sufficient).
  const dualProbe = (sid: string) => dualProbeVerdict(effectiveCfg(sid), sid)
  const sidOf = (ctx: { sessionID?: string }) => strArg(ctx.sessionID, "default")

  // ---- fork confirmation (session.created asks first when forkConfirm is on) --
  // The host form API is optional. When it is missing or create() fails we do
  // NOT fork silently: the session is marked "prompted" and the context hook
  // hands the model an in-band instruction to ask the user first.
  const formDomain = (host as { session?: { form?: Record<string, unknown> } } | null)?.session?.form
  const formCreate = formDomain && typeof formDomain.create === "function"
    ? (formDomain.create as (input: unknown) => Promise<{ id?: unknown }>)
    : null
  const forkFormApi: ForkConfirmFormPort | null =
    formCreate && formDomain ? { create: (input) => formCreate.call(formDomain, input) } : null
  const formCancel = formDomain && typeof formDomain.cancel === "function"
    ? (formDomain.cancel as (input: unknown) => Promise<unknown>)
    : null
  const cancelForkForms = (sid: string, formIDs: string[]): void => {
    if (!formCancel || !formDomain) return
    for (const formID of formIDs) {
      void Promise.resolve()
        .then(() => formCancel.call(formDomain, { sessionID: sid, formID }))
        .catch(() => { /* already answered/cancelled — nothing to do */ })
    }
  }
  /**
   * session.created entry point: fork immediately only when confirmation is off,
   * otherwise create the boolean form and wait for form.replied(fork:true).
   */
  const requestAutoRunFork = async (sessionID: string): Promise<string> => {
    const sid = sessionID || "default"
    // Subagents never fork: only the user's own (root) session may be asked.
    if (subagentSessions.has(sid)) return "skipped"
    const eff = effectiveCfg(sid)
    return requestForkConfirmation({
      sessionID: sid,
      forkConfirm: eff.forkConfirm !== false,
      autoRun: eff.autoRun !== false,
      disabled: isSessionDisabled(sid),
      hasRun: runBySession.has(sid),
      tracker: forkConfirmTracker,
      form: forkFormApi,
      begin: () => beginAutoRun(cfg, sid),
    })
  }
  /** session reset: run ledger + pending injection + pending confirm form. */
  const resetAutoRunSession = (sid: string): void => {
    cancelForkForms(sid, clearAutoRun(sid))
  }
  /** Confirm state only (session re-enable): never touches an existing run. */
  const dropForkConfirmSession = (sid: string): void => {
    cancelForkForms(sid, forgetForkConfirm(forkConfirmTracker, sid).formIDs)
  }
  const recordForkConsent = (sid: string): void => {
    touchCappedMap(forkConfirmedSessions, sid, true)
    dropForkConfirmSession(sid)
  }
  /** form.replied: fork only on an explicit yes from the form's own session. */
  const resolveForkFormReply = (formID: string, sessionID: string, answer: unknown): string => {
    const res = applyForkConfirmReply(forkConfirmTracker, formID, sessionID, answer)
    if (res.status === "fork" && res.sessionID) {
      // A delegated child session is never allowed to fork, even if a stale
      // form somehow answered yes.
      if (subagentSessions.has(res.sessionID) || !beginAutoRun(effectiveCfg(res.sessionID), res.sessionID)) return "skipped"
      recordForkConsent(res.sessionID)
    }
    return res.status
  }
  /** form.cancelled: drop the mapping, never fork. */
  const resolveForkFormCancel = (formID: string, sessionID: string): string =>
    applyForkConfirmCancel(forkConfirmTracker, formID, sessionID).status

  // ---- context threshold guidance (model-visible channel) ----------------
  // `tool.execute.before` is the only place the host reports a context ratio;
  // remember the last reading per session so the "context" hook can tell the
  // MODEL what to do. Nothing is inferred when no ratio was ever reported.
  const contextRatioBySession = new Map<string, number>()
  const contextWarnedBySession = new Set<string>()
  const compactFailedBySession = new Set<string>()

  /**
   * Text for the model (invisible to the user's message) when the context
   * ratio crosses a threshold.
   * - warn: injected once per crossing, then stays quiet.
   * - force + action:"compact": the host was compacted directly → no text.
   * - force + action:"ask": the model chooses (compact now, or finish the
   *   current step with a much narrower scope); re-sent until it acts.
   * - force + host compact FAILED: tells the model to ask the user to /compact.
   */
  const contextGuidance = (sessionID: string): string | null => {
    const sid = sessionID || "default"
    const eff = effectiveCfg(sid)
    if (compactFailedBySession.has(sid)) {
      return (
        "Nightmare: context is past the force threshold and the automatic compact call FAILED. " +
        "Stop new exploration; ask the user to run /compact before continuing."
      )
    }
    const ratio = contextRatioBySession.get(sid)
    if (typeof ratio !== "number" || !Number.isFinite(ratio)) return null
    const level = checkContext(eff, ratio)
    if (level === "ok") {
      contextWarnedBySession.delete(sid)
      compactFailedBySession.delete(sid)
      return null
    }
    const pct = Math.round(ratio * 100)
    if (level === "warn") {
      if (contextWarnedBySession.has(sid)) return null
      contextWarnedBySession.add(sid)
      return (
        `Nightmare: context is at ${pct}% (warn threshold ${Math.round(eff.context.warnAt * 100)}%). ` +
        "Narrow the scope now — prefer targeted reads/searches, and do not re-read what you already have."
      )
    }
    if (eff.context.action === "compact") return null
    return (
      `Nightmare: context is at ${pct}%, past the force threshold ` +
      `${Math.round(eff.context.forceAt * 100)}%. Choose now: run /compact to compact this conversation, ` +
      "or finish the current step with a much narrower scope and stop. Do not start new exploration."
    )
  }


  // ---- dynamic tool defs (assess + mirror): rebuilt by settings.set so the
  // TUI overlay takes real effect on the registered tools (see
  // refreshDynamicTools). Factory snapshots are recreated, never mutated.
  const readDistill = (sid: string) => pendingDistill(sid, getPersona())
  const applyResult = (sid: string, r: MirrorResultInput) => applyMirrorResult(sid, r)
  const buildDynamicTools = (): Record<string, ToolDef> => ({
    nightmare_assess: createAssesserTool(dualProbe, (sid) => ({
      refineAfterAccept: effectiveCfg(sid).refineAfterAccept ?? assesserCfg.refineAfterAccept,
      maxFixRounds: effectiveCfg(sid).maxFixRounds ?? assesserCfg.maxFixRounds,
    })),
    nightmare_mirror: createMirrorTool(readDistill, applyResult, (sid) => ({
      defaultTarget: effectiveMirrorTarget(sid),
    })),
  })
  const dynamicTools = buildDynamicTools()
  // Read-only quota/balance report from the @slkiser/opencode-quota cache.
  // No network, no writes, no credentials; exposed as a tool + RPC for the TUI.
  const quotaToolBase = createQuotaTool()
  // Every quota read carries the live provider probe too: "no cache" must not
  // mean "no balance". The cache stays the fallback; the probe is additive.
  const quotaTool = {
    ...quotaToolBase,
    execute: async (args: Record<string, unknown>) => {
      const report = await quotaToolBase.execute(args)
      let live = liveQuota.snapshot()
      if (live.providers.length === 0) live = await liveQuota.refresh()
      return `${report}\n\n${liveQuotaReport(live.providers, live.fetchedAt)}`
    },
  }

  // Server-side session host for Mirror (same-session generate, no child
  // sessions). Bound late against the live host object.
  const mirrorHostOf = (hostObj: unknown): { generate: (input: { sessionID: string; prompt: string }) => Promise<{ text: string }>; context: (input: { sessionID: string }) => Promise<unknown> } | null => {
    try {
      const session = (hostObj as { session?: unknown } | null)?.session
      if (!session || typeof session !== "object") return null
      const s = session as Record<string, unknown>
      if (typeof s.generate !== "function" || typeof s.context !== "function") return null
      return {
        generate: (input) => (s.generate as (i: unknown) => Promise<{ text: string }>)(input),
        context: (input) => (s.context as (i: unknown) => Promise<unknown>)(input),
      }
    } catch {
      return null
    }
  }

  // ---- authoritative host usage (OpenCode v2.0.26) ----------------------
  // `ctx.session.get({sessionID})` returns SessionInfo with the host's
  // CUMULATIVE { cost, tokens } (same buckets as session.usage.updated and
  // @slkiser/opencode-quota: input/output/reasoning/cache.read/cache.write).
  // This is the only source the budget gate trusts on v2; tool events carry
  // NO token fields (verified in @opencode/plugin/dist/promise/tool.d.ts), so
  // their len/4 text estimate is never fed to the budget while this host
  // capability exists.
  type HostSessionGet = (input: unknown) => Promise<unknown>
  const hostSessionGet: HostSessionGet | null = (() => {
    try {
      const session = (host as { session?: { get?: unknown } } | null)?.session
      const fn = session?.get
      return typeof fn === "function" ? (fn as HostSessionGet).bind(session) : null
    } catch {
      return null
    }
  })()
  const hostUsageCapable = hostSessionGet !== null
  const HOST_USAGE_TTL_MS = 2000
  const hostUsageSyncedAt = new Map<string, number>()
  const hostUsageInflight = new Map<string, Promise<boolean>>()

  const sessionUsageInfo = async (sid: string): Promise<unknown> => {
    if (hostSessionGet) {
      try {
        return await hostSessionGet({ sessionID: sid })
      } catch {
        /* try the legacy path shape below */
      }
      try {
        return await hostSessionGet({ path: { id: sid } })
      } catch {
        /* fall through to client.session.get shapes */
      }
    }
    return callSessionGet(host, sid)
  }

  /** Hydrate the host cumulative snapshot (TTL + singleflight). Never throws. */
  const syncHostUsage = (sid: string, force = false): Promise<boolean> => {
    const id = sid || "default"
    if (!hostUsageCapable) return Promise.resolve(false)
    const now = Date.now()
    const last = hostUsageSyncedAt.get(id) ?? 0
    if (!force && now - last < HOST_USAGE_TTL_MS && getHostUsage(id)) return Promise.resolve(true)
    const inflight = hostUsageInflight.get(id)
    if (inflight) return inflight
    const run = (async (): Promise<boolean> => {
      try {
        const info = await sessionUsageInfo(id)
        const rec = isRecord(info) ? info : null
        const tokens = rec && isRecord(rec.tokens) ? rec.tokens : null
        // No token object = host has no measurement; never record a fake 0.
        if (!tokens) return false
        const cost = rec && typeof rec.cost === "number" ? rec.cost : 0
        recordHostUsage(id, cost, tokens)
        hostUsageSyncedAt.set(id, Date.now())
        while (hostUsageSyncedAt.size > 50) {
          const oldest = hostUsageSyncedAt.keys().next().value as string | undefined
          if (oldest === undefined) break
          hostUsageSyncedAt.delete(oldest)
        }
        return true
      } catch {
        return false
      } finally {
        hostUsageInflight.delete(id)
      }
    })()
    hostUsageInflight.set(id, run)
    return run
  }

  // ---- per-model usage (quota-style breakdown) ---------------------------
  // SessionInfo only carries session totals. Per-model rows come from the
  // session history: each assistant message records `model` + `tokens`/`cost`.
  // Read-only scan with a short TTL; failures degrade to the last good scan.
  type HostContextFn = (input: { sessionID: string }) => Promise<unknown>
  const hostContext: HostContextFn | null = (() => {
    try {
      const session = (host as { session?: { context?: unknown } } | null)?.session
      const fn = session?.context
      return typeof fn === "function" ? (fn as HostContextFn).bind(session) : null
    } catch {
      return null
    }
  })()
  const MODELS_TTL_MS = 4000
  interface ModelsScan { ok: boolean; at: number; rows: ModelUsageLine[] }
  const modelsCache = new Map<string, ModelsScan>()
  const collectModels = async (sid: string, force = false): Promise<ModelsScan | null> => {
    const id = sid || "default"
    const cached = modelsCache.get(id)
    if (!force && cached && Date.now() - cached.at < MODELS_TTL_MS) return cached
    if (!hostContext) return cached ?? null
    try {
      const messages = await hostContext({ sessionID: id })
      const rec: ModelsScan = { ok: true, at: Date.now(), rows: aggregateModelUsage(messages) }
      touchCappedMap(modelsCache, id, rec)
      return rec
    } catch {
      return cached ?? null
    }
  }

  // Re-register rebuilt assess/mirror defs after a settings.set mutation.
  // Discovers live tool ids by name (never assumes the id scheme); anything
  // not found is reported, never silently claimed as applied.
  const refreshDynamicTools = async (): Promise<{ refreshed: string[]; missing: string[] }> => {
    const rebuilt = buildDynamicTools()
    for (const [name, def] of Object.entries(rebuilt)) {
      tools[name] = def
      dynamicTools[name] = def
    }
    const refreshed: string[] = []
    const missing: string[] = []
    try {
      const toolApi = (host as { tool?: { transform?: unknown; reload?: () => Promise<void> } }).tool
      type RefreshEditor = {
        list: () => Array<{ id: string; name?: string }>
        update: (id: string, fn: (tool: Record<string, unknown>) => void) => void
        add: (tool: Record<string, unknown>) => void
      }
      const transform = toolApi?.transform as unknown as ((cb: (editor: RefreshEditor) => void) => Promise<unknown>) | undefined
      if (typeof transform !== "function") {
        for (const name of Object.keys(rebuilt)) missing.push(name)
        return { refreshed, missing }
      }
      await transform((editor) => {
        for (const [name, def] of Object.entries(rebuilt)) {
          const wrap = async (input: unknown, context: { sessionID?: string }) =>
            toToolResult(
              await def.execute(asRecord(input), { directory: instanceDir, sessionID: context.sessionID }),
            )
          const found = editor.list().find((t) => t.name === name || t.id === name)
          if (found) {
            editor.update(found.id, (tool) => {
              tool.description = def.description
              tool.input = def.args
              tool.execute = wrap
            })
            refreshed.push(name)
          } else {
            editor.add({ name, description: def.description, input: def.args, execute: wrap })
            refreshed.push(`${name} (added)`)
          }
        }
      })
      try {
        await toolApi?.reload?.()
      } catch { /* reload best-effort */ }
    } catch {
      for (const name of Object.keys(rebuilt)) if (!refreshed.includes(name)) missing.push(name)
    }
    return { refreshed, missing }
  }

  const liveSettingsSnapshot = (sessionID = "default", scope: "session" | "global" = "session") => {
    const e = scope === "global" ? cfg : effectiveCfg(sessionID)
    return {
      permissionsMode: e.permissions.mode,
      refineAfterAccept: e.refineAfterAccept ?? assesserCfg.refineAfterAccept,
      mirrorTarget: scope === "global" ? (cfg.mirror?.target ?? mirrorCfg.defaultTarget) : effectiveMirrorTarget(sessionID),
      mirrorModel: typeof e.mirror?.model === "string" && e.mirror.model.trim() ? e.mirror.model.trim() : null,
      orchestratorPersona: e.orchestratorPersona ?? "",
      subagentConcurrency: e.subagentConcurrency,
      maxFixRounds: clampFixRounds(e.maxFixRounds ?? assesserCfg.maxFixRounds),
      disabledTools: [...e.disabledTools],
      budget: e.budget,
      context: e.context,
    }
  }

  // Mirror with a dedicated model. v2.0.26 `session.generate` has NO model
  // field, so the only accurate path is a CHILD session created with that
  // model (nested under the parent), generate, then remove it. Only used when
  // the user configures `mirror.model`; default stays same-session (no child
  // session ever created). Failure falls back to the session model once.
  const mirrorModelWarned = new Set<string>()
  // Child sessions created solely for a mirror-model run. Their own
  // execution.succeeded must NEVER trigger another Mirror (recursion guard).
  const mirrorChildSessions = new Set<string>()
  const trackMirrorChild = (sid: string): void => {
    mirrorChildSessions.add(sid)
    while (mirrorChildSessions.size > 50) {
      const oldest = mirrorChildSessions.values().next().value as string | undefined
      if (oldest === undefined) break
      mirrorChildSessions.delete(oldest)
    }
  }
  // Subagent (child) sessions: their prompts are delegated tasks, not user
  // preferences. Mirror must never distill them into the shared profile.
  const subagentSessions = new Set<string>()
  /** child session id → parent session id (for subtree refreshes on completion). */
  const parentOfSubagent = new Map<string, string>()
  const markSubagentSession = (sid: string, isChild: boolean, parentID?: string): void => {
    if (!sid) return
    if (!isChild) {
      subagentSessions.delete(sid)
      parentOfSubagent.delete(sid)
      return
    }
    subagentSessions.delete(sid)
    subagentSessions.add(sid)
    if (parentID) parentOfSubagent.set(sid, parentID)
    while (subagentSessions.size > 200) {
      const oldest = subagentSessions.values().next().value as string | undefined
      if (oldest === undefined) break
      subagentSessions.delete(oldest)
      parentOfSubagent.delete(oldest)
    }
  }
  /**
   * Is this a delegated (child) session? The event map is authoritative for
   * sessions created since load; a miss falls back to the host record once and
   * caches the answer. Used to refuse forks in subagent sessions.
   */
  const isChildSession = async (sid: string): Promise<boolean> => {
    if (!sid) return false
    if (subagentSessions.has(sid)) return true
    try {
      const session = (host as { session?: { get?: (input: unknown) => Promise<unknown> } } | null)?.session
      if (!session || typeof session.get !== "function") return false
      const info = await session.get({ sessionID: sid })
      const rec = isRecord(info) ? info : null
      const parentID = rec && typeof rec.parentID === "string" ? rec.parentID : ""
      if (parentID) {
        markSubagentSession(sid, true, parentID)
        return true
      }
      markSubagentSession(sid, false)
      return false
    } catch {
      return false
    }
  }
  const generateMirrorWithModel = async (
    session: Record<string, unknown>,
    sid: string,
    prompt: string,
    modelRef: string,
  ): Promise<{ text: string }> => {
    const { create, remove } = session
    const generate = session.generate
    if (typeof create !== "function" || typeof remove !== "function" || typeof generate !== "function") {
      throw new Error("host lacks session.create/remove")
    }
    const slash = modelRef.indexOf("/")
    if (slash <= 0) throw new Error(`invalid mirror model ref "${modelRef}"`)
    const providerID = modelRef.slice(0, slash)
    const id = modelRef.slice(slash + 1)
    const created = await (create as (i: unknown) => Promise<unknown>).call(session, {
      parentID: sid,
      model: { providerID, id },
      title: "nightmare-mirror",
    })
    const rec = isRecord(created) ? created : null
    const childID = rec && typeof rec.sessionID === "string"
      ? rec.sessionID
      : rec && typeof rec.id === "string" ? rec.id : ""
    if (!childID) throw new Error("session.create returned no session id")
    trackMirrorChild(childID)
    try {
      const out = await (generate as (i: unknown) => Promise<unknown>).call(session, { sessionID: childID, prompt })
      const text = isRecord(out) && typeof out.text === "string" ? out.text : ""
      return { text }
    } finally {
      try {
        await (remove as (i: unknown) => Promise<unknown>).call(session, { sessionID: childID })
      } catch {
        /* best-effort cleanup; a leftover child session is reported by the host, not hidden */
      }
      mirrorChildSessions.delete(childID)
    }
  }

  // Single entry for automatic + RPC-triggered Mirror: singleflight inside
  // runMirrorNow dedupes; reads live cfg so settings.set takes effect.
  const triggerMirror = async (sid: string): Promise<{ ok: boolean; state: string; note: string }> => {
    const id = sid || "default"
    if (subagentSessions.has(id)) {
      return { ok: false, state: "skipped", note: "child session (subagent) — mirror skipped" }
    }
    // Defensive: if session.created was missed (plugin reload mid-session), ask
    // the host once whether this is a child session.
    try {
      const info = await (host as { session?: { get?: (i: { sessionID: string }) => Promise<unknown> } })?.session?.get?.({ sessionID: id })
      if (isRecord(info) && typeof info.parentID === "string" && info.parentID) {
        markSubagentSession(id, true)
        return { ok: false, state: "skipped", note: "child session (subagent) — mirror skipped" }
      }
    } catch {
      /* no host lookup → fall through */
    }
    if (isMirrorRunning(id)) return { ok: false, state: "running", note: "mirror already running for this session" }
    const mh = mirrorHostOf(host)
    if (!mh) return { ok: false, state: "failed", note: "host session.generate/context unavailable on this host" }
    const eff = effectiveCfg(id)
    const modelRef = typeof eff.mirror?.model === "string" ? eff.mirror.model.trim() : ""
    const hostSession = (host as { session?: Record<string, unknown> } | null)?.session
    const routed = modelRef && hostSession
      ? {
          ...mh,
          generate: async (input: { sessionID: string; prompt: string }) => {
            try {
              return await generateMirrorWithModel(hostSession, input.sessionID, input.prompt, modelRef)
            } catch (err) {
              if (!mirrorModelWarned.has(id)) {
                mirrorModelWarned.add(id)
                const msg = err instanceof Error ? err.message : String(err)
                console.warn(`nightmare: mirror model "${modelRef}" unavailable (${msg}) — falling back to the session model.`)
              }
              return mh.generate(input)
            }
          },
        }
      : mh
    const res = await runMirrorNow(routed, { hard: eff.budget.hard, mirrorTarget: effectiveMirrorTarget(id) }, id)
    return { ok: res.ok, state: res.state, note: res.note }
  }

  // RPC handlers: the only writer path for TUI-driven changes. Every handler
  // resolves (envelope with ok:false on error) — never throws into the host.
  const statusSnapshotFor = (sid: string, models?: ModelsScan | null): unknown => {
    const eff = effectiveCfg(sid)
    return buildStatusSnapshot({
      sessionID: sid,
      soft: eff.budget.soft,
      hard: eff.budget.hard,
      warnAt: eff.context.warnAt,
      forceAt: eff.context.forceAt,
      action: eff.context.action,
      disabled: isSessionDisabled(sid),
      models: models?.rows,
      modelsSource: models && models.ok ? "host" : "none",
      modelsAt: models?.at ?? null,
    })
  }

  /** Read-only fork snapshot + host session tree for one session. */
  const forkViewFor = async (sid: string): Promise<ForkView> => {
    const run = runBySession.get(sid) ?? null
    const rec = forkBySession.get(sid) ?? null
    const fork = rec?.pipe ?? run?.fork ?? null
    const sessions = await listHostSessions(host)
    return buildForkView({
      sessionID: sid,
      isSubagent: subagentSessions.has(sid) || sessions.some((s) => s.id === sid && !!s.parentID),
      run: run ? { runID: run.runID, stage: run.stage } : null,
      fork,
      sessions,
    })
  }

  const rpcHandlers = {
    "settings.get": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const scope = rec.scope === "global" ? "global" : "session"
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      return {
        ok: true,
        scope,
        ...(scope === "session" ? { sessionID: sid } : {}),
        snapshot: liveSettingsSnapshot(sid, scope),
      }
    },
    "settings.set": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const scope = rec.scope === "global" ? "global" : "session"
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      const base = scope === "global" ? cfg : effectiveCfg(sid)
      const v = validateSettingsPatch(input, base.context)
      const applied: string[] = []
      if (scope === "session") {
        // Session-only overlay: apply to this conversation, never to cfg and
        // never to the config file, so new sessions keep the global defaults.
        const prev = sessionSettings.get(sid) ?? {}
        const next: SessionSettings = { ...prev }
        if (v.permissionsMode) {
          next.permissionsMode = v.permissionsMode
          applied.push("permissionsMode")
        }
        if (v.refineAfterAccept !== undefined) {
          next.refineAfterAccept = v.refineAfterAccept
          applied.push("refineAfterAccept")
        }
        if (v.mirrorTarget) {
          next.mirrorTarget = v.mirrorTarget
          applied.push("mirrorTarget")
        }
        if (v.mirrorModel !== undefined) {
          next.mirrorModel = v.mirrorModel
          applied.push("mirrorModel")
        }
        if (v.orchestratorPersona !== undefined) {
          next.orchestratorPersona = v.orchestratorPersona
          applied.push("orchestratorPersona")
        }
        if (v.subagentConcurrency !== undefined) {
          next.subagentConcurrency = v.subagentConcurrency
          applied.push("subagentConcurrency")
        }
        if (v.maxFixRounds !== undefined) {
          next.maxFixRounds = v.maxFixRounds
          applied.push("maxFixRounds")
        }
        if (v.disabledTools !== undefined) {
          next.disabledTools = v.disabledTools
          applied.push("disabledTools")
        }
        if (v.budgetSoft || v.budgetHard) {
          next.budget = clampDualBudget(v.budgetSoft ?? base.budget.soft, v.budgetHard ?? base.budget.hard)
          applied.push("budget")
        }
        if (v.context) {
          next.context = v.context
          applied.push("context")
        }
        if (applied.length > 0) rememberSessionSettings(sid, next)
        return {
          ok: true,
          scope: "session",
          sessionID: sid,
          applied,
          rejected: v.rejected,
          persisted: false,
          configPath: configFilePath(),
          toolsRefreshed: [],
          toolsMissing: [],
          snapshot: liveSettingsSnapshot(sid, "session"),
        }
      }
      // Global scope: the persisted default every new session inherits.
      if (v.permissionsMode) {
        cfg.permissions = { mode: v.permissionsMode }
        applied.push("permissionsMode")
      }
      if (v.refineAfterAccept !== undefined) {
        cfg.refineAfterAccept = v.refineAfterAccept
        assesserCfg.refineAfterAccept = v.refineAfterAccept
        applied.push("refineAfterAccept")
      }
      if (v.mirrorTarget) {
        cfg.mirror = { ...(cfg.mirror ?? {}), target: v.mirrorTarget }
        mirrorCfg.defaultTarget = v.mirrorTarget
        applied.push("mirrorTarget")
      }
      if (v.mirrorModel !== undefined) {
        cfg.mirror = { ...(cfg.mirror ?? {}), model: v.mirrorModel }
        applied.push("mirrorModel")
      }
      if (v.orchestratorPersona !== undefined) {
        cfg.orchestratorPersona = v.orchestratorPersona
        applied.push("orchestratorPersona")
      }
      if (v.subagentConcurrency !== undefined) {
        cfg.subagentConcurrency = v.subagentConcurrency
        applied.push("subagentConcurrency")
      }
      if (v.maxFixRounds !== undefined) {
        cfg.maxFixRounds = v.maxFixRounds
        assesserCfg.maxFixRounds = v.maxFixRounds
        applied.push("maxFixRounds")
      }
      if (v.disabledTools !== undefined) {
        cfg.disabledTools = v.disabledTools
        applied.push("disabledTools")
      }
      if (v.budgetSoft || v.budgetHard) {
        cfg.budget = clampDualBudget(v.budgetSoft ?? cfg.budget.soft, v.budgetHard ?? cfg.budget.hard)
        applied.push("budget")
      }
      if (v.context) {
        cfg.context = v.context
        applied.push("context")
      }
      // Persist the changed subset so a reconnect cannot restore factory
      // defaults. Best-effort: in-memory mutation already succeeded; a failed
      // write is reported honestly (persisted:false) instead of pretending.
      const persistPatch: Record<string, unknown> = {}
      if (v.permissionsMode) persistPatch.permissions = { mode: v.permissionsMode }
      if (v.refineAfterAccept !== undefined) persistPatch.refineAfterAccept = v.refineAfterAccept
      if (v.mirrorTarget !== undefined || v.mirrorModel !== undefined) {
        const mirror: Record<string, unknown> = {}
        if (v.mirrorTarget !== undefined) mirror.target = v.mirrorTarget
        if (v.mirrorModel !== undefined) mirror.model = v.mirrorModel
        persistPatch.mirror = mirror
      }
      if (v.orchestratorPersona !== undefined) persistPatch.orchestratorPersona = v.orchestratorPersona
      if (v.budgetSoft || v.budgetHard) {
        persistPatch.budget = { soft: cfg.budget.soft, hard: cfg.budget.hard }
      }
      if (v.context) persistPatch.context = cfg.context
      if (v.subagentConcurrency !== undefined) persistPatch.subagentConcurrency = cfg.subagentConcurrency
      if (v.maxFixRounds !== undefined) persistPatch.maxFixRounds = cfg.maxFixRounds
      if (v.disabledTools !== undefined) persistPatch.disabledTools = cfg.disabledTools
      let persisted = true
      let persistError: string | undefined
      if (Object.keys(persistPatch).length > 0) {
        try {
          await persistConfigPatch(persistPatch)
        } catch (e) {
          persisted = false
          persistError = e instanceof Error ? e.message : String(e)
        }
      }
      const tools = await refreshDynamicTools()
      return {
        ok: true,
        scope: "global",
        applied,
        rejected: v.rejected,
        persisted,
        configPath: configFilePath(),
        ...(persistError ? { persistError } : {}),
        toolsRefreshed: tools.refreshed,
        toolsMissing: tools.missing,
        snapshot: liveSettingsSnapshot(sid, "global"),
      }
    },
    "status.get": async (input: unknown): Promise<unknown> => {
      const sid = isRecord(input) && typeof input.sessionID === "string" && input.sessionID ? input.sessionID : "default"
      // Hydrate from the host first: a plugin loaded mid-session (or a TUI
      // opened before any new usage event) must still show host token totals
      // for existing history, not "—". Failure degrades to the honest
      // unknown/fallback path inside buildStatusSnapshot.
      try {
        await syncHostUsage(sid, false)
      } catch {
        /* unknown stays unknown; never fabricate 0 */
      }
      const models = await collectModels(sid, false)
      return {
        ok: true,
        status: statusSnapshotFor(sid, models),
      }
    },
    "fork.view": async (input: unknown): Promise<unknown> => {
      const sid = isRecord(input) && typeof input.sessionID === "string" && input.sessionID
        ? input.sessionID
        : ""
      if (!sid) return { ok: false, error: "fork.view needs { sessionID: string }" }
      try {
        return { ok: true, view: await forkViewFor(sid) }
      } catch (err) {
        return { ok: false, error: `fork.view failed: ${String((err as Error)?.message ?? err).slice(0, 160)}` }
      }
    },
    "session.set": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      if (typeof rec.disabled !== "boolean") {
        return { ok: false, error: "session.set needs { disabled: boolean }" }
      }
      const disabled = setSessionDisabled(sid, rec.disabled)
      // Restore the user's original behaviour for this session: the auto-run
      // ledger/injection and any pending fork-confirm form are dropped.
      if (disabled) resetAutoRunSession(sid)
      // Task says server-first: the reply carries the confirmed snapshot so the
      // TUI only flips the switch when the server actually applied it.
      try {
        await syncHostUsage(sid, false)
      } catch {
        /* unknown stays unknown */
      }
      const models = await collectModels(sid, false)
      return { ok: true, sessionID: sid, disabled, restored: disabled, snapshot: statusSnapshotFor(sid, models) }
    },
    "clock.set": async (input: unknown): Promise<unknown> => clockSet(input),
    "clock.clear": async (input: unknown): Promise<unknown> => clockClear(input),
    "budget.reset": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      const sid = typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : "default"
      // The baseline is captured from the CURRENT reading, so refresh the host
      // snapshot (and the delegated subtree) first. Resetting an unknown/stale
      // counter produced baseline 0, which made the next snapshot look like the
      // reset never happened ("TUI says reset, gate still counts").
      try {
        await syncHostUsage(sid, true)
      } catch {
        /* unknown stays unknown — baseline falls back to the recorded value */
      }
      try {
        await syncSubtreeUsage(sid, true)
      } catch {
        /* subtree best-effort */
      }
      // Clear both halves of the lock: the consumption baseline (host totals
      // are cumulative, so a counter reset alone would be re-added on the next
      // snapshot) and the sticky hard-kill marker. Configured limits untouched.
      const reset = resetUsage(sid)
      clearKilled(sid)
      const persisted = patchSessionState(sid, {
        usageBaseline: {
          tokens: reset.baseline.tokens,
          usd: reset.baseline.usd,
          subtreeTokens: reset.subtreeBaseline.tokens,
          subtreeUsd: reset.subtreeBaseline.usd,
        },
      })
      const used = getAuthoritativeUsage(sid)
      const models = await collectModels(sid, false)
      return {
        ok: true,
        sessionID: sid,
        baseline: reset.baseline,
        before: reset.before,
        used,
        persisted,
        status: statusSnapshotFor(sid, models),
      }
    },
    "tools.list": async (): Promise<unknown> => {
      try {
        const domain = (host as {
          tool?: { list?: () => Promise<unknown> }
        }).tool
        const raw = await domain?.list?.()
        const rows = Array.isArray(raw) ? raw : []
        const names: string[] = []
        for (const row of rows) {
          if (!isRecord(row) || typeof row.id !== "string") continue
          if (row.id === "nightmare_session_control") continue
          names.push(row.id)
        }
        return {
          ok: true,
          tools: [...new Set(names)].sort((a, b) => a.localeCompare(b)),
        }
      } catch (e) {
        return {
          ok: false,
          tools: [],
          error: e instanceof Error ? e.message : String(e),
        }
      }
    },
    "quota.get": async (input: unknown): Promise<unknown> => {
      const rec = isRecord(input) ? input : {}
      // `json:true` returns the structured summary so the TUI can build compact
      // sidebar rows without re-parsing the human report text. Read-only.
      if (rec.json === true) {
        try {
          const summary = readQuotaState(resolveQuotaStateDir())
          // Refresh targets cheaply (config may have changed) then read the
          // lazy snapshot. First read with no cache waits once so the sidebar
          // does not show an empty live section on a cold start.
          refreshQuotaTargets()
          let live = liveQuota.snapshot()
          if (live.providers.length === 0) live = await liveQuota.refresh()
          return { ok: true, state: summary, live }
        } catch (e) {
          return {
            ok: false,
            error: redactQuotaText(e instanceof Error ? e.message : String(e)),
          }
        }
      }
      const report = await quotaTool.execute(rec)
      // Append the live probe so the report dialog shows balance/quota even
      // when the @slkiser/opencode-quota cache is missing.
      let live = liveQuota.snapshot()
      if (live.providers.length === 0) live = await liveQuota.refresh()
      const liveText = liveQuotaReport(live.providers, live.fetchedAt)
      return { ok: true, report: `${report}\n\n${liveText}` }
    },
    "mirror.trigger": async (input: unknown): Promise<unknown> => {
      const sid = isRecord(input) && typeof input.sessionID === "string" && input.sessionID ? input.sessionID : "default"
      return triggerMirror(sid)
    },
  }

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
      (sid) => checkSoft(effectiveCfg(sid).budget.soft, sid).used,
      (sid) => getCompactCount(sid),
      (sid) => effectiveCfg(sid),
    ),
    // Read-only: fork snapshot + where this session sits in the host tree.
    // The TUI sidebar renders the same view via the `fork.view` RPC.
    nightmare_fork_view: {
      description:
        "Read-only: show this session's fork snapshot (runID/stage/time/todo/usage) and its parent/subagent/native-fork structure. Subagent sessions report why they cannot fork.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => forkViewFor(sidOf(ctx as { sessionID?: string })),
    },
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
    nightmare_assess: dynamicTools.nightmare_assess,
    nightmare_testflight: createTestflightTool((ctxDir) => dirOf(ctxDir)),
    nightmare_mirror: dynamicTools.nightmare_mirror,
    // Read-only balance/quota from the quota plugin cache (no network/writes).
    nightmare_quota: quotaTool,
    // ---- run 台账 lane: /run_nightmare 数据台账（start/accept/compare/resume/report 纯数据层，不调模型不起 agent）----
    nightmare_run: createRunNightmareTool({
      fork: (sid) => forkTodoSession(effectiveCfg(sid), sid),
      probe: (sid) => dualProbeVerdict(effectiveCfg(sid), sid), // 复用既有 dualProbe（hard→stop 才阻断）
      todos: (sid) => runTodoStateOf(sid), // accept/compare 的真实列表校验（缺失即 fail-closed）
      revision: (sid) => defaultTodoStore.revision(sid), // 仅 lineage 守卫
      getRun: (sid) => runBySession.get(sid) ?? null,
      saveRun: (run) => {
        touchCappedMap(runBySession, run.sessionID, run)
        if (run.stage === "forked") recordForkConsent(run.sessionID)
      },
      maxFixRounds: (sid) => effectiveCfg(sid).maxFixRounds,
      forkConfirm: (sid) => effectiveCfg(sid).forkConfirm !== false, // start 需 confirm:true（默认开启）
      isSubagent: (sid) => isChildSession(sid), // 子代理会话永不 fork
    }),
    // ---- per-session switch: turn the plugin off for one conversation ----
    nightmare_session_control: {
      description:
        "Per-session plugin switch. op=disable stops all nightmare behaviour for this session (budget/context gates, Mirror, auto-run) and refuses other nightmare_* tools; the destructive-command denylist stays enforced. op=enable turns it back on. op=status reads the flag.",
      args: {
        type: "object",
        properties: { op: { type: "string", enum: ["disable", "enable", "status"] } },
        required: ["op"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const op = strArg(a.op)
        if (op === "disable") {
          const disabled = setSessionDisabled(sid, true)
          // Restore original behaviour: drop the auto ledger, pending injection
          // and any pending fork-confirm form/fallback mark.
          resetAutoRunSession(sid)
          return { sessionID: sid, disabled, restored: true }
        }
        if (op === "enable") {
          const disabled = setSessionDisabled(sid, false)
          // A form asked while disabled is stale: drop it, do not fork later.
          dropForkConfirmSession(sid)
          return { sessionID: sid, disabled }
        }
        if (op === "status") {
          return {
            sessionID: sid,
            disabled: isSessionDisabled(sid),
            autoRun: cfg.autoRun,
            forkConfirm: effectiveCfg(sid).forkConfirm !== false,
            run: runBySession.get(sid) ?? null,
          }
        }
        throw new Error(`nightmare: illegal session op "${op.slice(0, 16)}" (disable|enable|status).`)
      },
    },
    // ---- todo lane: fail-closed list; setStatus clearing triggers auto-assess ----
    nightmare_todo_create: {
      description:
        "Create the session goal list (single active list). The pre-create fork snapshot only runs after the user agreed to fork (form yes / confirm:true); subagent sessions never snapshot.",
      args: {
        type: "object",
        properties: {
          objective: { type: "string" },
          items: { type: "array", items: { type: "string" } },
          confirm: { type: "boolean" },
        },
        required: ["objective"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const child = await isChildSession(sid)
        const eff = effectiveCfg(sid)
        const explicit = (a as { confirm?: unknown }).confirm === true
        // Every fork is user-decided: the implicit pre-create snapshot is only
        // taken for a confirmed session (or when confirmation is turned off).
        const confirmed = eff.forkConfirm === false || forkConfirmedSessions.has(sid) || explicit
        // Fork timing: snapshot the PRE-create (possibly empty) state first,
        // so rollback restores what existed before this list — not the new list.
        const preTodo = !child && confirmed ? defaultTodoStore.snapshot(sid) : null
        const objective = strArg(a.objective)
        const items = Array.isArray(a.items) ? (a.items as unknown[]).filter((t) => typeof t === "string") as string[] : []
        const list = defaultTodoStore.createList(sid, objective, items)
        let fork: SessionFork | null = null
        if (!child && confirmed) {
          fork = forkTodoSession(eff, sid, preTodo)
          if (explicit) recordForkConsent(sid)
        }
        // New list ⇒ prior fix-round accounting is stale.
        fixRoundsBySession.delete(sid)
        // New list ⇒ new revision lineage: settled run conclusions are stale and dropped.
        // Keep a stage=forked run: it is the /run_nightmare intake handle
        // (start → todo_create → accept must survive this call).
        const priorRun = runBySession.get(sid)
        if (priorRun && priorRun.stage !== "forked") runBySession.delete(sid)
        return {
          list,
          forked: fork !== null,
          forkNote: fork
            ? fork.note
            : child
              ? "fork skipped: subagent sessions never fork."
              : "fork skipped: user confirmation required (pass confirm:true after the user agrees, or answer the fork form).",
        }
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
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const item = defaultTodoStore.addItem(sid, strArg(a.title))
        const stage = runBySession.get(sid)?.stage
        if (stage === "done" || stage === "stopped") runBySession.delete(sid)
        return item
      },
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
              stale: isRunBindingStale(marked, runTodoStateOf(sid)),
              reason:
                `todo cleared at revision ${defaultTodoStore.revision(sid)} — run "${marked.runID}" marked assessing; ` +
                `call nightmare_run compare with { match, gaps[] } for a real verdict (hard-budget gate decides fix/stop); ` +
                `prior cleared conclusions are stale after any mutation, never an acceptance pass.`,
            },
          }
        }
        // 非 run（或 run 已终态）：只有绑定真的失效（列表关闭/objective 替换/lineage 回退）
        // 才丢弃；正常的 setStatus 递增不再误删。
        if (run && isRunBindingStale(run, runTodoStateOf(sid))) {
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
      description: "Fork now: snapshot usage/todo/config into memory (overwrites previous fork). Needs a user-confirmed fork when forkConfirm is on (pass confirm:true only after the user agreed).",
      args: { type: "object", properties: { confirm: { type: "boolean" } } },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        if (await isChildSession(sid)) {
          throw new Error("nightmare_todo_fork: subagent sessions never fork (only the user's own session can fork).")
        }
        requireForkConfirm(
          effectiveCfg(sid).forkConfirm !== false,
          (a as { confirm?: unknown }).confirm,
          "nightmare_todo_fork",
        )
        const fork = forkTodoSession(effectiveCfg(sid), sid)
        recordForkConsent(sid)
        return fork
      },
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
      description: "Overwrite persona. scope=global (default) writes the all-session shared persona and persists it across reconnects; scope=session writes only this session's override. Over-limit refused (distill first), never truncated.",
      args: {
        type: "object",
        properties: { text: { type: "string" }, scope: { type: "string", enum: ["global", "session"] } },
        required: ["text"],
      },
      execute: async (a, ctx) => {
        const sid = sidOf(ctx as { sessionID?: string })
        const scope = a.scope === "session" ? "session" : "global"
        const text = strArg(a.text)
        const out = setPersona(text, scope === "session" ? sid : undefined)
        if (scope === "global") {
          await persistConfigPatch({ persona: out }).catch(() => undefined)
        }
        return { persona: out, scope }
      },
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

  if (cfg.autoCommit) {
    tools.nightmare_commit = {
      description: "Commit staged changes only (never add -A). Requires private-repo check. Gated by budget + disabledTools.",
      args: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
      execute: async (a, ctx) => {
        // H-7: staged-only, no `git add -A`. No local budget check: the
        // before-gate already refuses hard-killed sessions (incl. commit).
        if (isDisabled(effectiveCfg(sidOf(ctx as { sessionID?: string })), "nightmare_commit")) {
          throw new Error(disabledMessage("nightmare_commit"))
        }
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

  const fallbackWarned = new Set<string>()

  const onEvent = async ({ event }: { event: { type: string; properties?: Record<string, unknown> } }) => {
      const p = event.properties ?? {}
      const toolName = strArg(p.tool ?? p.name)
      if (event.type === "tool.execute.before") {
        const sessionID = strArg(p.sessionID, "default")
        // 0) Destructive-command denylist FIRST — enforced in both
        // sandbox and full modes; full CANNOT bypass. Payload-based only.
        const denyReason = matchDenyReason(extractCommandText(p as Record<string, unknown>, toolName))
        if (denyReason) {
          throw new Error(deniedMessage(denyReason))
        }
        // Per-session switch: everything except the denylist above is off.
        if (isSessionDisabled(sessionID)) return
        const eff = effectiveCfg(sessionID)
        // Dual-track: killed sessions refused first (incl. commit).
        assertNotKilled(sessionID)
        // Host usage hydration BEFORE the gate (TTL + singleflight). The host
        // snapshot is cumulative and authoritative; without it a mid-session
        // plugin reload would gate on an empty counter. Failures stay unknown
        // (gate open, never fabricated usage).
        try {
          await syncHostUsage(sessionID, false)
        } catch {
          /* unknown stays unknown */
        }
        // Delegated child sessions are separate sessions: fold their tokens
        // into this gate (throttled). Without this, a fan-out to subagents
        // would leave the parent budget row flat while real spend grows.
        try {
          await syncSubtreeUsage(sessionID)
        } catch {
          /* subtree unavailable → gate stays on the parent-only reading */
        }
        const hard = checkHard(eff.budget.hard, sessionID)
        if (hard.exceeded) {
          throw new Error(hard.text)
        }
        const soft = checkSoft(eff.budget.soft, sessionID)
        if (soft.exceeded) {
          console.warn(soft.text) // reference only — never throws
        }
        if (toolName && isDisabled(eff, toolName)) throw new Error(disabledMessage(toolName))
        // 1) Sandbox advisory (sandbox only; full = silent pass on ordinary
        // tools). Reference only — never throws; host sandbox stays authoritative.
        if (toolName && eff.permissions.mode !== "full" && !toolName.startsWith("nightmare_")) {
          console.warn(`nightmare: sandbox mode — external tool "${toolName}" passes with advisory review only (denylist still enforced; host sandbox remains authoritative).`)
        }
        // Context self-judgment near thresholds (ratio supplied by host when available)
        const ratio = Number(p.contextRatio ?? p.contextUsage ?? NaN)
        if (Number.isFinite(ratio)) {
          // Remember the reading: the "context" hook turns it into guidance the
          // model can actually act on (ratio is the only signal we get, and it
          // arrives here, not in the hook).
          contextRatioBySession.set(sessionID, ratio)
          const v = checkContext(eff, ratio)
          if (v === "force") {
            try {
              const note = await maybeCompact(host, eff, sessionID)
              if (note.compacted) {
                incCompact(sessionID) // success-only counting
                compactFailedBySession.delete(sessionID)
                console.warn(note.text)
              } else {
                // action:"ask" (or no host API): the model decides. The
                // guidance text reaches it through the "context" hook.
                console.warn(note.text)
              }
            } catch (e) {
              // Host compact threw: tell the model to ask the user for /compact.
              compactFailedBySession.add(sessionID)
              console.warn((e as Error).message) /* no incCompact on failure */
            }
          } else if (v === "warn") {
            console.warn(`nightmare: context ${(ratio * 100).toFixed(0)}% ≥ warnAt — consider narrowing scope.`)
          } else {
            compactFailedBySession.delete(sessionID)
          }
        }
      }
      if (event.type === "tool.execute.after") {
        const sessionID = strArg(p.sessionID, "default")
        // Per-session switch: no measurement, no sticky-kill warning, no profile
        // auto-collect while the plugin is off for this session.
        if (isSessionDisabled(sessionID)) return
        // v2.0.26 `execute.after` has NO token fields. Tool output text is
        // not usage, and even numeric-looking output is not a token count.
        // While the host exposes session.get, the cumulative host snapshot is
        // the ONLY usage source — nothing is recorded from tool events.
        // Hosts without session.get keep the documented legacy fallback.
        if (!hostUsageCapable) {
          const found = extractUsageFromEvent(p as Record<string, unknown>)
          recordUsage(sessionID, found.tokens, found.usd)
          if (found.estimated && !fallbackWarned.has(sessionID)) {
            fallbackWarned.add(sessionID)
            console.warn(
              `nightmare: host session.get unavailable — budget uses tool-output ~estimates for session "${sessionID}" (approx., not exact).`,
            )
          }
        }
        // Arm the sticky kill marker so the next before-gate refuses directly.
        const hard = checkHard(effectiveCfg(sessionID).budget.hard, sessionID)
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

  return {
    tools,
    onEvent,
    rpcHandlers,
    refreshDynamicTools,
    mirrorHostOf,
    triggerMirror,
    syncHostUsage,
    syncSubtreeUsage,
    hostAgents,
    agentsInjectionEnabled: () => cfg.agentsInjection !== false,
    collectModels,
    isMirrorChildSession: (sid: string) => mirrorChildSessions.has(sid),
    isSubagentSession: (sid: string) => subagentSessions.has(sid),
    parentOfSubagent: (sid: string) => parentOfSubagent.get(sid) ?? null,
    markSubagentSession,
    isSessionDisabled,
    orchestratorPersona: (sid: string) => effectiveCfg(sid || "default").orchestratorPersona ?? "",
    subagentConcurrency: (sid: string) => effectiveCfg(sid || "default").subagentConcurrency,
    contextGuidance,
    orchestratorAgent: () => (process.env.NIGHTMARE_ORCHESTRATOR_AGENT || "orchestrator").trim().toLowerCase(),
    beginAutoRun: (sid: string) => beginAutoRun(cfg, sid),
    requestAutoRunFork,
    resolveForkFormReply,
    resolveForkFormCancel,
    takeAutoRunPrompt,
    rearmAutoRunPrompt,
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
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

/** Minimal surface `attachSessionHooks` needs from a built instance (testable). */
export interface SessionHookTarget {
  isSessionDisabled(sessionID: string): boolean
  takeAutoRunPrompt(sessionID: string): string | null
  rearmAutoRunPrompt(sessionID: string): void
  /** Model-visible context-threshold guidance (null = nothing to say). */
  contextGuidance(sessionID: string): string | null
  orchestratorAgent(): string
  orchestratorPersona(sessionID: string): string
  subagentConcurrency(sessionID: string): number
  /** Live delegation targets from the host agent registry (cached). */
  hostAgents(): Promise<AgentSummary[]>
  /** False when the user turned the agents-section replacement off. */
  agentsInjectionEnabled(): boolean
}

/**
 * Wire the host session hooks:
 *  - "prompt": only a fallback (visible suffix) when no "context" hook exists;
 *  - "context": re-armed run intake (while the run is still `forked`) +
 *    orchestrator persona, both invisible to the user's visible message text.
 * Never throws: a missing/broken host hook must not break prompts.
 */
export async function attachSessionHooks(ctx: unknown, built: SessionHookTarget): Promise<void> {
  let contextHookInstalled = false
  try {
    const sessionHook = (ctx as {
      session?: { hook?: (name: string, cb: (ev: unknown) => void) => Promise<unknown> }
    }).session?.hook
    if (typeof sessionHook !== "function") {
      console.warn("nightmare: host session.hook unavailable — auto-run ledger still created, prompt injection off.")
      return
    }
    await sessionHook.call((ctx as { session: unknown }).session, "prompt", (ev: unknown) => {
      try {
        const rec = isRecord(ev) ? ev : null
        const prompt = rec && isRecord(rec.prompt) ? rec.prompt as Record<string, unknown> : null
        const sid = rec && typeof rec.sessionID === "string" ? rec.sessionID : ""
        if (!sid) return
        if (built.isSessionDisabled(sid)) return
        // A new user message re-arms the intake while the run is still
        // `forked`, so a greeting-first turn cannot burn the only prompt.
        built.rearmAutoRunPrompt(sid)
        if (!prompt || typeof prompt.text !== "string") return
        // Context hook is the invisible channel; only fall back to mutating the
        // visible prompt if that channel is unavailable.
        if (contextHookInstalled) return
        const injected = built.takeAutoRunPrompt(sid)
        if (!injected) return
        prompt.text = `${prompt.text}\n\n${injected}`
      } catch {
        /* injection must never break a prompt */
      }
    })
    await sessionHook.call((ctx as { session: unknown }).session, "context", async (ev: unknown) => {
      try {
        const rec = isRecord(ev) ? ev : null
        if (!rec) return
        const sid = typeof rec.sessionID === "string" ? rec.sessionID : ""
        if (!sid || built.isSessionDisabled(sid)) return
        const system = Array.isArray(rec.system) ? rec.system as unknown[] : null
        if (!system) return
        // Invisible one-shot intake (consumed here, so the user's prompt text
        // stays exactly what they typed).
        const intake = built.takeAutoRunPrompt(sid)
        if (intake) system.push({ type: "text", text: intake })
        // Context-threshold guidance reaches the MODEL, not the console. For
        // action:"ask" this is what makes "let the model choose" real; for a
        // failed forced compact it tells the model to ask for /compact.
        const guidance = built.contextGuidance(sid)
        if (guidance) system.push({ type: "text", text: guidance })
        const agent = typeof rec.agent === "string" ? rec.agent.trim().toLowerCase() : ""
        // Delegation targets are injected ONLY for the orchestrator (the agent
        // that actually delegates). Injecting "you can call subagent" into a
        // subagent's own prompt is wrong: fixer/explorer cannot delegate, and
        // telling them otherwise invites refused calls (or nesting).
        if (agent && agent === built.orchestratorAgent() && built.agentsInjectionEnabled()) {
          try {
            const agents = await built.hostAgents()
            if (agents.length > 0) {
              const result = injectAgentsSection(system, agents, { self: agent })
              // Opt-in diagnostic: never prints prompt text, only what happened
              // and which names were offered. Default off (no log noise).
              if (process.env.NIGHTMARE_DEBUG_AGENTS === "1") {
                const names = agents.map((a) => `${a.name}:${a.mode ?? "?"}${a.hidden ? ":hidden" : ""}`).join(",")
                console.warn(
                  `nightmare: agents injection ${result.replaced > 0 ? "replaced" : "appended"} self=${agent} registry=${names}`,
                )
              }
            }
          } catch {
            /* registry unavailable → leave the prompt untouched */
          }
        }
        if (!agent || agent !== built.orchestratorAgent()) return
        const concurrency = built.subagentConcurrency(sid)
        system.push({
          type: "text",
          text:
            `Subagent concurrency limit: at most ${concurrency} subagents may RUN at the same time. ` +
            `This is a concurrency cap, not a total budget: the total number of subagents over the task is unlimited. ` +
            `Queue the rest and start each new one when a running slot frees up. ` +
            `If the host or OMO enforces a lower background/subagent concurrency, obey the lower value (do not double-count).`,
        })
        const text = built.orchestratorPersona(sid).trim()
        if (!text) return
        system.push({ type: "text", text })
      } catch {
        /* persona/intake injection must never break a request */
      }
    })
    contextHookInstalled = true
  } catch {
    console.warn("nightmare: session.hook(\"prompt\"|\"context\") registration failed — prompt injection off.")
  }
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
          execute: async (input, context) => {
            const sid = context.sessionID || "default"
            if (
              name.startsWith("nightmare_") &&
              name !== "nightmare_session_control" &&
              built.isSessionDisabled(sid)
            ) {
              throw new Error(
                `nightmare: plugin is disabled for session "${sid}" — call nightmare_session_control with op="enable" to turn it back on.`,
              )
            }
            return toToolResult(
              await def.execute(asRecord(input), { directory: instanceDir, sessionID: context.sessionID }),
            )
          },
        })
      }
    })
    // Slash commands registered on the SERVER: Web/Desktop/TUI list these in
    // their "/" menu. The TUI additionally intercepts Enter for these exact
    // names and opens the native dialog (see tui.tsx); other clients get a
    // short posted note instead of silently doing nothing.
    const postCommandNote = async (sessionID: string, text: string): Promise<void> => {
      try {
        const session = (ctx as unknown as {
          session?: { prompt?: (input: unknown) => Promise<unknown> }
        }).session
        if (!session || typeof session.prompt !== "function") return
        await session.prompt.call(session, {
          sessionID,
          text,
          delivery: "steer",
          resume: false,
        })
      } catch {
        /* a command note must never fail the command */
      }
    }
    const quotaCmd = createQuotaTool()
    try {
      const command = (ctx as unknown as {
        command?: {
          transform?: (cb: (editor: { add: (def: unknown) => void }) => void) => Promise<unknown>
        }
      }).command
      if (command && typeof command.transform === "function") {
        await command.transform((editor) => {
          editor.add({
            name: "nightmare_settings_global",
            description:
              "Nightmare: edit persisted GLOBAL defaults (new sessions inherit). Opens the TUI dialog; other clients get a short note.",
            execute: async (invocation: { sessionID: string }) => {
              await postCommandNote(
                invocation.sessionID,
                "Nightmare 全局设置请在 TUI 中使用 /nightmare_settings_global 打开（命令面板 → Nightmare: GLOBAL settings）。",
              )
            },
          })
          editor.add({
            name: "nightmare_stop",
            description: "Nightmare: stop budget/context gates, Mirror and other nightmare tools for this session.",
            execute: async (invocation: { sessionID: string }) => {
              await built.rpcHandlers["session.set"]({
                sessionID: invocation.sessionID,
                disabled: true,
              })
              await postCommandNote(
                invocation.sessionID,
                "Nightmare 已为本会话停用；/nightmare-on 可恢复。",
              )
            },
          })
          editor.add({
            name: "nightmare_quota",
            description: "Nightmare: read-only provider balance/quota from the opencode-quota cache.",
            execute: async (invocation: { sessionID: string }) => {
              const report = await quotaCmd.execute({})
              await postCommandNote(invocation.sessionID, report)
            },
          })
          editor.add({
            name: "budget-refresh",
            description:
              "Clear this session's budget consumption and hard-kill marker (soft/hard limits stay unchanged).",
            execute: async (invocation: { sessionID: string }) => {
              const res = await built.rpcHandlers["budget.reset"]({
                sessionID: invocation.sessionID,
              }) as { ok?: boolean; used?: { tokens?: number; usd?: number }; error?: string }
              const tokens = typeof res?.used?.tokens === "number" ? res.used.tokens : 0
              const usd = typeof res?.used?.usd === "number" ? res.used.usd : 0
              await postCommandNote(
                invocation.sessionID,
                res?.ok === false
                  ? `预算刷新失败：${res.error ?? "unknown error"}`
                  : `预算消耗已清空（设定值不变）：tokens=${tokens}, usd=${usd}。`,
              )
            },
          })
        })
      }
    } catch {
      console.warn("nightmare: host command.transform unavailable — server slash commands disabled.")
    }
    // RPC: settings/status/clock/mirror for the TUI lane. Missing host RPC
    // support degrades to tools-only mode (never throws into setup).
    let rpcDispose: (() => Promise<void>) | undefined
    try {
      const reg = await (ctx as unknown as {
        rpc?: { register?: (def: unknown, handlers: unknown) => Promise<{ dispose?: () => Promise<void> }> }
      }).rpc?.register?.(NIGHTMARE_RPC, built.rpcHandlers)
      if (reg && typeof reg.dispose === "function") rpcDispose = reg.dispose
    } catch {
      console.warn("nightmare: host rpc.register unavailable — TUI RPC disabled (tools still work).")
    }
    // Server event drain (event-driven, no timers/polling): cumulative usage
    // for honest status numbers + automatic same-session Mirror on execution
    // end. Generate-triggered events are ignored via isMirrorRunning so the
    // worker can never recurse. Failures never touch the main flow.
    const eventAbort = new AbortController()
    const eventDrain = (async (): Promise<void> => {
      try {
        const subscribe = (ctx as unknown as {
          event?: { subscribe?: (opts?: unknown) => AsyncIterable<unknown> }
        }).event?.subscribe
        if (typeof subscribe !== "function") return
        const stream = await subscribe.call(
          (ctx as unknown as { event: unknown }).event,
          { signal: eventAbort.signal },
        )
        for await (const ev of stream) {
          if (eventAbort.signal.aborted) break
          const t = isRecord(ev) ? ev.type : undefined
          const data = isRecord(ev) ? (isRecord(ev.data) ? ev.data : undefined) : undefined
          if (t === "session.usage.updated" && data && typeof data.sessionID === "string") {
            // Cumulative host snapshot: record replaces, never adds.
            recordHostUsage(data.sessionID, typeof data.cost === "number" ? data.cost : 0, data.tokens)
          } else if (
            t === "form.replied" &&
            data &&
            typeof data.id === "string" &&
            typeof data.sessionID === "string"
          ) {
            // forkConfirm: only an explicit `answer.fork === true` from the
            // session the form belongs to creates the run ledger.
            built.resolveForkFormReply(
              data.id,
              data.sessionID,
              data.answer,
            )
          } else if (t === "form.cancelled" && data && typeof data.id === "string") {
            built.resolveForkFormCancel(
              data.id,
              typeof data.sessionID === "string" ? data.sessionID : "",
            )
          } else if (t === "session.created" && data && typeof data.sessionID === "string") {
            // Auto mode: one run ledger per NEW ROOT session. Child sessions
            // (subagents) carry parentID and are skipped.
            const isChild = typeof data.parentID === "string" && !!data.parentID
            built.markSubagentSession(
              data.sessionID,
              isChild,
              typeof data.parentID === "string" ? data.parentID : undefined,
            )
            if (!isChild) {
              // forkConfirm (default on): ask first; the reply handler above
              // does the actual fork. Never blocks the event drain.
              void built.requestAutoRunFork(data.sessionID).catch(() => {
                /* create failures are recorded as "prompted" inside */
              })
            }
          } else if (t === "session.execution.succeeded" && data && typeof data.sessionID === "string") {
            const sid = data.sessionID
            if (built.isSessionDisabled(sid)) continue
            // Mirror's own throwaway child session must never trigger a Mirror
            // (would recurse / double-spend): skip it entirely.
            if (built.isMirrorChildSession(sid)) continue
            // Refresh the authoritative snapshot for the finished turn, then
            // let Mirror run (own generate noise guarded, no recursion).
            void built.syncHostUsage(sid, true).catch(() => { /* unknown stays unknown */ })
            void built.syncSubtreeUsage(sid, true).catch(() => { /* subtree best-effort */ })
            void built.collectModels(sid, true).catch(() => { /* keep last good scan */ })
            // Subagent sessions are delegated tasks, not user profile evidence.
            if (built.isSubagentSession(sid)) {
              // The child just finished: fold its spend into the parent's
              // subtree row now instead of waiting for the parent's next tool
              // call (otherwise the parent shows a stale, half-counted total).
              const parent = built.parentOfSubagent(sid)
              if (parent) void built.syncSubtreeUsage(parent, true).catch(() => { /* best-effort */ })
              continue
            }
            if (isMirrorRunning(sid)) continue
            void built.triggerMirror(sid).catch(() => { /* triggerMirror never rejects; belt-and-suspenders */ })
          } else if (
            (t === "session.execution.failed" ||
              t === "session.execution.interrupted" ||
              t === "session.compaction.ended" ||
              t === "session.idle") &&
            data &&
            typeof data.sessionID === "string"
          ) {
            if (built.isSessionDisabled(data.sessionID)) continue
            void built.syncHostUsage(data.sessionID, true).catch(() => { /* unknown stays unknown */ })
          }
        }
      } catch {
        /* event stream unavailable/closed — TUI mirror.trigger RPC still covers Mirror */
      }
    })()
    void eventDrain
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
    await attachSessionHooks(ctx, built)
    return async () => {
      eventAbort.abort()
      try {
        await rpcDispose?.()
      } catch { /* dispose best-effort */ }
    }
  },
})

export { buildNightmare }
