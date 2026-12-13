import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { clampFixRounds } from "../agents/assesser.js"
import type { MirrorTarget } from "../agents/mirror.js"
import { MAX_FIX_ROUNDS } from "../agents/pipeline.js"
import { DEFAULT_HARD, DEFAULT_SOFT, clampDualBudget } from "../budget.js"
import type { BudgetTrack } from "../budget.js"
import { resolveForkConfirm } from "../fork-confirm.js"
import { MAX_PERSONA_CHARS } from "../persona.js"
import { MAX_SUBAGENT_CONCURRENCY } from "../settings-rpc.js"
import { numArg } from "./contracts.js"
import * as path from "node:path"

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

export function clampBytes(v: unknown, fb: number): number {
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
  if (!cfg.budget || typeof cfg.budget !== "object" || Array.isArray(cfg.budget)) {
    cfg.budget = clampDualBudget(DEFAULT_SOFT, DEFAULT_HARD)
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
    const raw = (cfg.budget ?? {}) as unknown as Record<string, unknown>
    const legacy = [fileBudget, explicitBudget].some(value =>
      value && typeof value === "object" && ("limit" in value || "unit" in value || "onExceeded" in value))
    if (!legacy || isTrackObj(fileBudget) || isTrackObj(explicitBudget)) {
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
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue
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
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid Nightmare configuration")
      current = raw
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    deepMerge(current, patch)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(temp, JSON.stringify(current, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      await fs.rename(temp, file)
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {})
    }
    return { path: file }
  }
  const run = configWriteChain.then(task, task)
  configWriteChain = run.catch(() => undefined)
  return run
}
export function normalizePermissionMode(v: unknown): PermissionMode {
  const s = typeof v === "string" ? v.trim().toLowerCase() : ""
  return s === "full" ? "full" : "sandbox"
}
