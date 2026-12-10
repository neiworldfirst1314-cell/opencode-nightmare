// src/agents/assesser.ts — 验收代理（Assesser lane，纯逻辑、零运行时依赖）。
//
// 触发：todolist 清空后（pending == 0，见 shouldTriggerAssess）。
// 状态机（assess）：
//   有不足 findings.length > 0 ─┬─ 预算充足 → { pass:false, fix }（返回 fix 任务，附缺陷清单）
//                                └─ 预算不足 → { pass:false }（如实上报停止，不返工，不抛错谎称阻断）
//   无不足 ─┬─ refineAfterAccept 开 && 预算充足 → { pass:true, refined:true }（做一次细化 polish）
//            └─ 否则 → { pass:true, refined:false }（直接通过）
// 验收结论机读结构：{ pass, findings, fixed, refined }（+ 可选 fix / note）。
//
// 约束：无常驻、无定时器、无 IO、无 host 调用；仅 import type（无运行时依赖、无循环）。

import type { BudgetState } from "../usage.js";

// ---------------------------------------------------------------- 类型

/** 缺陷严重度：major 必须修，minor 建议修，nit 可忽略。 */
export type FindingSeverity = "major" | "minor" | "nit";

export interface AssesserFinding {
  /** 稳定 id，便于 fix 轮次去重，缺省由 assess() 补齐为 f1/f2…。 */
  id: string;
  severity: FindingSeverity;
  /** 相关文件（相对路径），无则省略。 */
  file?: string;
  /** 相关行号（1-based），无则省略。 */
  line?: number;
  /** 缺陷描述（一句话）。 */
  detail: string;
  /** 修复建议，无则省略。 */
  suggestion?: string;
}

/** 返工任务：预算充足且有不足时返回，交回 worker 队列。 */
export interface AssesserFixTask {
  kind: "fix";
  /** 缺陷清单（已截断上限，见 MAX_FINDINGS）。 */
  findings: AssesserFinding[];
  /** 给 worker 的一句话指令。 */
  instruction: string;
  /** 允许的最大返工轮次（默认见 MAX_FIX_ROUNDS）。 */
  maxRounds: number;
}

/** 默认返工最大轮次（超轮即停止，防止无限返工烧预算）。 */
export const MAX_FIX_ROUNDS = 2;
/** 返工轮次上限（用户可配范围 0..MAX_FIX_ROUNDS_CAP；0 = 不返工）。 */
export const MAX_FIX_ROUNDS_CAP = 10;

export interface AssesserConfig {
  /**
   * 验收通过后是否做一次细化（默认 false = 直接通过）。
   * 开启且预算充足时，结论 refined=true（恰好一次 polish，不循环）。
   */
  refineAfterAccept: boolean;
  /**
   * 最多返工轮次（用户可配；0 = 有缺陷也不返工，直接如实停止）。
   * 默认 MAX_FIX_ROUNDS，上限 MAX_FIX_ROUNDS_CAP。
   */
  maxFixRounds: number;
}

export const DEFAULT_ASSESSER_CONFIG: AssesserConfig = {
  refineAfterAccept: false,
  maxFixRounds: MAX_FIX_ROUNDS,
};

/**
 * 解析验收配置：显式参数 > NIGHTMARE_REFINE_AFTER_ACCEPT / NIGHTMARE_MAX_FIX_ROUNDS 环境变量 > 默认。
 * 显式参数未给出的字段才走 env；"1"/"true"（大小写不敏感）视为开。
 */
export function resolveAssesserConfig(explicit?: Partial<AssesserConfig>): AssesserConfig {
  const cfg: AssesserConfig = { ...DEFAULT_ASSESSER_CONFIG, ...(explicit ?? {}) };
  if (explicit?.refineAfterAccept === undefined) {
    const v = (process.env.NIGHTMARE_REFINE_AFTER_ACCEPT ?? "").trim().toLowerCase();
    if (v === "1" || v === "true") cfg.refineAfterAccept = true;
  }
  if (explicit?.maxFixRounds === undefined) {
    cfg.maxFixRounds = clampFixRounds(process.env.NIGHTMARE_MAX_FIX_ROUNDS);
  }
  cfg.maxFixRounds = clampFixRounds(cfg.maxFixRounds);
  return cfg;
}

/** 验收结论（机读结构）。 */
export interface AssesserVerdict {
  /** 是否通过。false = 未通过（附 fix 或如实停止）。 */
  pass: boolean;
  /** 本轮发现的缺陷（已做上限截断 + id 补齐）。 */
  findings: AssesserFinding[];
  /** 已修复项的 id（本函数不执行修复，固定返回调用方传入的 fixed）。 */
  fixed: string[];
  /** 是否触发了一次细化（仅 pass && refineAfterAccept && 预算充足时为 true）。 */
  refined: boolean;
  /** 未通过且预算充足时存在：返工任务。 */
  fix?: AssesserFixTask;
  /** 人读一句话（脱敏：只含计数与 id，不含源码/密钥）。 */
  note: string;
}

export interface AssessInput {
  /** 本轮检查发现的缺陷（空 = 无不足）。 */
  findings: AssesserFinding[];
  /** 已修复项 id（透传进结论，供管线统计）。 */
  fixed?: string[];
  /** 验收配置（默认 refineAfterAccept=false）。 */
  config?: AssesserConfig;
  /**
   * 预算是否充足（调用方按 usage/budget 接口判断后传入）。
   * true = 允许返工/细化；false = 如实上报停止。
   */
  budgetSufficient: boolean;
  /** 当前返工已用轮次（供 fix.maxRounds 计算剩余；默认 0）。 */
  fixRoundsUsed?: number;
}

/** 缺陷清单上限（低内存 guard，超出截断并在 note 中声明）。 */
export const MAX_FINDINGS = 50;

/** Clamp a user/env value into 0..MAX_FIX_ROUNDS_CAP. Non-numbers fall back. */
export function clampFixRounds(value: unknown, fallback: number = MAX_FIX_ROUNDS): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (n < 0) return 0;
  return Math.min(n, MAX_FIX_ROUNDS_CAP);
}

// ---------------------------------------------------------------- 触发条件

/**
 * todolist 清空后触发验收：pending == 0 即触发。
 * total 仅用于 note 文案；pending 非数/为负按 0 处理（触发）。
 */
export function shouldTriggerAssess(pendingTodos: number, _totalTodos?: number): boolean {
  if (!Number.isFinite(pendingTodos) || pendingTodos <= 0) return true;
  return false;
}

// ---------------------------------------------------------------- 判定（纯函数，无 IO）

function cleanFinding(f: AssesserFinding, idx: number): AssesserFinding {
  const severity: FindingSeverity =
    f.severity === "major" || f.severity === "minor" || f.severity === "nit" ? f.severity : "minor";
  const out: AssesserFinding = {
    id: typeof f.id === "string" && f.id ? f.id.slice(0, 64) : `f${idx + 1}`,
    severity,
    detail: typeof f.detail === "string" ? f.detail.slice(0, 500) : String(f.detail ?? "").slice(0, 500),
  };
  if (typeof f.file === "string" && f.file) out.file = f.file.slice(0, 256);
  if (Number.isInteger(f.line) && (f.line as number) > 0) out.line = f.line;
  if (typeof f.suggestion === "string" && f.suggestion) out.suggestion = f.suggestion.slice(0, 500);
  return out;
}

/**
 * 验收判定（状态机实现，纯函数）：
 * - 有不足 + 预算充足 → pass:false + fix（含缺陷清单）。
 * - 有不足 + 预算不足 → pass:false，无 fix（如实上报停止）。
 * - 无不足 + refineAfterAccept开 + 预算充足 → pass:true + refined:true（一次 polish）。
 * - 无不足 + 其他 → pass:true + refined:false（直接通过）。
 */
export function assess(input: AssessInput): AssesserVerdict {
  const raw = Array.isArray(input.findings) ? input.findings : [];
  const truncated = raw.length > MAX_FINDINGS;
  const findings = raw.slice(0, MAX_FINDINGS).map(cleanFinding);
  const fixed = Array.isArray(input.fixed) ? input.fixed.filter((s) => typeof s === "string").slice(0, MAX_FINDINGS) : [];
  const cfg: AssesserConfig = { ...DEFAULT_ASSESSER_CONFIG, ...(input.config ?? {}) };
  const budgetOk = input.budgetSufficient === true;
  const truncNote = truncated ? `（清单超限，已截断至前 ${MAX_FINDINGS} 条，共 ${raw.length} 条）` : "";

  if (findings.length > 0) {
    const majors = findings.filter((f) => f.severity === "major").length;
    if (budgetOk) {
      const roundsUsed = Number.isInteger(input.fixRoundsUsed) && (input.fixRoundsUsed as number) > 0
        ? (input.fixRoundsUsed as number)
        : 0;
      const maxRounds = clampFixRounds(cfg.maxFixRounds);
      // User-configured ceiling: once the used rounds reach it, stop honestly
      // instead of handing back another fix task (0 = never rework).
      if (roundsUsed >= maxRounds) {
        return {
          pass: false,
          findings,
          fixed,
          refined: false,
          note:
            `nightmare assess: 未通过，发现 ${findings.length} 项缺陷（major ${majors}），` +
            `已达返工上限 ${roundsUsed}/${maxRounds}，停止返工并如实上报${truncNote}。`,
        };
      }
      return {
        pass: false,
        findings,
        fixed,
        refined: false,
        fix: {
          kind: "fix",
          findings,
          instruction:
            `返工：修复上述 ${findings.length} 项缺陷（major ${majors} 项优先），` +
            `修复后重新跑 testflight + assess。已用返工轮次 ${roundsUsed}/${maxRounds}。`,
          maxRounds,
        },
        note: `nightmare assess: 未通过，发现 ${findings.length} 项缺陷（major ${majors}），已返回 fix 任务（上限 ${maxRounds} 轮）${truncNote}。`,
      };
    }
    return {
      pass: false,
      findings,
      fixed,
      refined: false,
      note:
        `nightmare assess: 未通过，发现 ${findings.length} 项缺陷（major ${majors}），` +
        `但预算不足，如实上报停止，不再返工${truncNote}。`,
    };
  }

  if (cfg.refineAfterAccept && budgetOk) {
    return {
      pass: true,
      findings,
      fixed,
      refined: true,
      note: "nightmare assess: 通过（无不足），refineAfterAccept 开且预算充足，做一次细化 polish 后结束。",
    };
  }
  return {
    pass: true,
    findings,
    fixed,
    refined: false,
    note: cfg.refineAfterAccept
      ? "nightmare assess: 通过（无不足），refineAfterAccept 开但预算不足，直接通过，不细化。"
      : "nightmare assess: 通过（无不足），refineAfterAccept 关，直接通过。",
  };
}

/** 预算探针类型：由 Orchestrator 在接线层注入（读 usage/budget 接口）。 */
export type BudgetProbe = (sessionID: string) => Pick<BudgetState, "verdict" | "used">;

/** 预算是否充足：仅 verdict == "ok" 视为充足（warn/stop 均不返工不细化）。 */
export function isBudgetSufficientForAssess(probe: BudgetProbe, sessionID: string): boolean {
  try {
    return probe(sessionID).verdict === "ok";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 工具定义工厂（Orchestrator 粘贴接线用，本模块不自注册）

export interface AssesserToolDef {
  description: string;
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>;
}

/**
 * 生成 nightmare_assess 工具定义：todolist 清空后由管线调用。
 * args.findings 为缺陷数组（机读）；budget 由 probe 实时判断。
 */
export function createAssesserTool(
  probe: BudgetProbe,
  config?: AssesserConfig | ((sessionID: string) => AssesserConfig),
): AssesserToolDef {
  const resolveConfig = (sid: string): AssesserConfig =>
    typeof config === "function"
      ? { ...DEFAULT_ASSESSER_CONFIG, ...config(sid) }
      : { ...DEFAULT_ASSESSER_CONFIG, ...(config ?? {}) };
  return {
    description: "验收：todolist 清空后触发；有不足预算足则返回 fix 任务（轮次上限由 maxFixRounds 决定，0 = 不返工），预算不足或已达上限如实停止；无不足按 refineAfterAccept 决定 polish 或直接通过。",
    args: {
      type: "object",
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              severity: { type: "string", enum: ["major", "minor", "nit"] },
              file: { type: "string" },
              line: { type: "number" },
              detail: { type: "string" },
              suggestion: { type: "string" },
            },
          },
        },
        fixed: { type: "array", items: { type: "string" } },
        fixRoundsUsed: { type: "number" },
      },
    },
    execute: async (a, ctx) => {
      const sid = typeof ctx?.sessionID === "string" && ctx.sessionID ? ctx.sessionID : "default";
      const findings = Array.isArray(a.findings) ? (a.findings as AssesserFinding[]) : [];
      const fixed = Array.isArray(a.fixed) ? (a.fixed as string[]) : [];
      const rounds = typeof a.fixRoundsUsed === "number" ? a.fixRoundsUsed : 0;
      const cfg = resolveConfig(sid);
      return assess({ findings, fixed, config: cfg, budgetSufficient: isBudgetSufficientForAssess(probe, sid), fixRoundsUsed: rounds });
    },
  };
}

// ---------------------------------------------------------------- 接线说明（Orchestrator 合入 src/index.ts，见 docs/AGENTS.md）
export const ASSESSER_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts NightmarePlugin tools 表追加 nightmare_assess（createAssesserTool 产物），probe 注入为 (sid) => getBudgetState(cfg.budget, sid)。门控复用既有 disabledTools/budget，不另起。";
