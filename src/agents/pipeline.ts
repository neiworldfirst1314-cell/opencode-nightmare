// src/agents/pipeline.ts — 自动管线（Pipeline lane，纯逻辑、零运行时依赖）。
//
// 无人托管全自动：用户提要求即自动工作 + 检验。
// 每次任务自动含 designer 大纲（buildOutline）+ Assesser 验收（assess）。
// 工作前先 fork 当前会话（forkSession：快照 usage/todo/配置到内存对象，支持回滚 restoreFork）。
// 自主决策调度（planSchedule：按预算与任务类型选串/并行，总 agent 数 MAX_AGENTS=5 硬上限，超限排队）。
//
// 约束：纯函数 + 内存对象，无常驻、无定时器、无 IO、无 host 调用；
// 仅 import type（assesser/testflight/usage 类型），无运行时依赖、无循环。

import type { AssesserFinding, AssesserVerdict } from "./assesser.js";
import type { TestflightReport } from "./testflight.js";
import type { UsageStats } from "../usage.js";

// ---------------------------------------------------------------- 并发上限（硬上限，任何调用方不得突破）

/** 全系统至多 5 个 agent 并发（硬上限）。 */
export const MAX_AGENTS = 5;
/** 单任务返工最大轮次（与 assesser.MAX_FIX_ROUNDS 对齐，超轮即停止）。 */
export const MAX_FIX_ROUNDS = 2;
/** 配置/快照 JSON 上限（字符，低内存 guard，超出截断）。 */
export const FORK_CONFIG_MAX = 65_536;
/** todo 快照上限（条，超出截断并在 note 声明）。 */
export const FORK_TODO_MAX = 200;

export function clampAgents(n: unknown, fb = MAX_AGENTS): number {
  const v = typeof n === "number" ? Math.floor(n) : Number(n);
  if (!Number.isFinite(v) || v <= 0) return Math.min(fb, MAX_AGENTS);
  return Math.min(Math.floor(v), MAX_AGENTS);
}

// ---------------------------------------------------------------- 配置

export interface PipelineConfig {
  /** 本管线并发上限（经 clampAgents 钳制，永不大于 MAX_AGENTS）。 */
  maxAgents: number;
  /** 验收通过后是否做一次细化（默认 false，透传 assesser）。 */
  refineAfterAccept: boolean;
}

export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  maxAgents: MAX_AGENTS,
  refineAfterAccept: false,
};

export function resolvePipelineConfig(explicit?: Partial<PipelineConfig>): PipelineConfig {
  return {
    maxAgents: clampAgents(explicit?.maxAgents, DEFAULT_PIPELINE_CONFIG.maxAgents),
    refineAfterAccept: explicit?.refineAfterAccept ?? DEFAULT_PIPELINE_CONFIG.refineAfterAccept,
  };
}

// ---------------------------------------------------------------- 会话 fork（备份 → 回滚）

export interface TodoSnapshot {
  id: string;
  title: string;
  done: boolean;
}

/** fork 快照：usage/todo/配置的内存备份（usage 为只读时刻值，仅作记录）。 */
export interface SessionFork {
  sessionID: string;
  takenAt: string;
  usage: UsageStats;
  todos: TodoSnapshot[];
  /** 配置 JSON（已截断上限）；回滚时原样恢复。 */
  configJson: string;
  /** 快照是否被截断过（todo/config 任一截断即 true）。 */
  truncated: boolean;
  note: string;
}

function cleanTodo(t: TodoSnapshot, idx: number): TodoSnapshot {
  return {
    id: typeof t.id === "string" && t.id ? t.id.slice(0, 64) : `t${idx + 1}`,
    title: typeof t.title === "string" ? t.title.slice(0, 256) : "",
    done: t.done === true,
  };
}

/**
 * 工作前 fork：把 usage/todo/配置快照进内存对象。
 * 用法：管线 work 阶段前调用 forkSession；失败/返工超轮时用 restoreFork 回滚。
 */
export function forkSession(
  sessionID: string,
  usage: UsageStats,
  todos: TodoSnapshot[],
  configJson: string,
): SessionFork {
  const id = typeof sessionID === "string" && sessionID ? sessionID : "default";
  const list = Array.isArray(todos) ? todos : [];
  const truncatedTodos = list.length > FORK_TODO_MAX;
  const rawCfg = typeof configJson === "string" ? configJson : "";
  const truncatedCfg = rawCfg.length > FORK_CONFIG_MAX;
  return {
    sessionID: id,
    takenAt: new Date().toISOString(),
    usage: {
      tokens: Number.isFinite(usage?.tokens) && (usage.tokens as number) > 0 ? usage.tokens : 0,
      usd: Number.isFinite(usage?.usd) && (usage.usd as number) > 0 ? usage.usd : 0,
      compacts: Number.isFinite(usage?.compacts) && (usage.compacts as number) > 0 ? usage.compacts : 0,
    },
    todos: list.slice(0, FORK_TODO_MAX).map(cleanTodo),
    configJson: truncatedCfg ? rawCfg.slice(0, FORK_CONFIG_MAX) : rawCfg,
    truncated: truncatedTodos || truncatedCfg,
    note:
      `nightmare fork: session "${id}" 已备份` +
      (truncatedTodos || truncatedCfg ? "（部分截断：todo/config 超上限）" : "") +
      "。usage 计数只增不减，快照仅记录回滚点，不做扣减。",
  };
}

export interface RestorePlan {
  /** 恢复的 todo 快照（调用方写回 todoStore）。 */
  todos: TodoSnapshot[];
  /** 恢复的配置 JSON（调用方按需重载）。 */
  configJson: string;
  /** usage 处理说明：计数器只增不减，本次工作消耗的 delta 作废（逻辑丢弃），不回调。 */
  usageNote: string;
}

/**
 * 回滚：从 fork 恢复 todo/配置。usage 计数器是只追加的（见 usage.ts），
 * 物理上不扣减；回滚语义 = todo/配置恢复 + 本次 delta 作废声明。
 */
export function restoreFork(fork: SessionFork): RestorePlan {
  return {
    todos: fork.todos.map(cleanTodo),
    configJson: fork.configJson,
    usageNote:
      `nightmare rollback: session "${fork.sessionID}" 的 todo/配置已从 ${fork.takenAt} 快照恢复；` +
      `usage tokens/usd 计数只增不减，fork 后消耗的 delta 作废（逻辑丢弃，不回调）。`,
  };
}

// ---------------------------------------------------------------- 任务分类（启发式，调用方可覆盖）

/** 任务类型：simple（单文件小改）/ standard（常规）/ heavy（重构/迁移/多模块）。 */
export type TaskKind = "simple" | "standard" | "heavy";

const HEAVY_RE = /(重构|迁移|多模块|monorepo|micro-?service|multi-|migration|refactor)/i;

/**
 * 启发式分类：heavy 关键词或需求超 2000 字 → heavy；
 * 需求超 200 字 → standard；否则 simple。调用方可直接传入 TaskKind 覆盖。
 */
export function classifyTask(requirement: string): TaskKind {
  const len = typeof requirement === "string" ? requirement.length : 0;
  if (HEAVY_RE.test(requirement ?? "") || len > 2000) return "heavy";
  if (len > 200) return "standard";
  return "simple";
}

// ---------------------------------------------------------------- designer 大纲（每次任务自动含）

export const OUTLINE_SECTIONS = ["需求理解", "方案", "变更清单", "测试计划", "验收标准"] as const;

/**
 * designer 大纲（纯函数）：把用户要求展开为固定五节。
 * 需求原文截断 500 字后回填首节，避免大文本滞留内存。
 */
export function buildOutline(requirement: string): { sections: string[]; note: string } {
  const req = typeof requirement === "string" && requirement.trim()
    ? requirement.trim().slice(0, 500)
    : "(空要求：先请用户补充目标)";
  return {
    sections: [...OUTLINE_SECTIONS],
    note: `designer 大纲：${req}`,
  };
}

// ---------------------------------------------------------------- 调度（自主决策：串/并行 + 硬上限 + 超限排队）

export type AgentKind = "designer" | "worker" | "testflight" | "assesser" | "fixer";

export interface AgentSlot {
  id: string;
  kind: AgentKind;
  status: "running" | "queued";
}

export interface SchedulePlan {
  /** 串行（省预算/预算不足）或并行（预算充足 + 任务值得拆分）。 */
  mode: "serial" | "parallel";
  /** 本轮运行位（长度永不大于 maxAgents ≤ MAX_AGENTS）。 */
  slots: AgentSlot[];
  /** 超限排队位（按顺序等待 running 位释放）。 */
  queued: AgentSlot[];
  /** 人读说明（含任务类型与预算依据）。 */
  note: string;
}

function slot(kind: AgentKind, n: number, status: AgentSlot["status"]): AgentSlot {
  return { id: `${kind}-${n}`, kind, status };
}

/**
 * 自主决策调度：
 * - 每次任务必含 designer（大纲）+ assesser（验收）；standard/heavy 另含 testflight。
 * - 预算不足 → 强制 serial（designer → worker → testflight? → assesser 依次跑，不占多位）。
 *   serial 下 slots 仍列出全链路位，但 status 均为 queued（除首位 running），语义 = 一次跑一位。
 *   为简化机读：serial 返回 slots=[首位 running]，余下全进 queued。
 * - 预算充足 → simple 直接 serial（无并行收益）；standard 并行（worker 与 testflight 准备位同跑）；
 *   heavy 并行（2 worker + testflight 同跑）。
 * - running 位总数钳制 ≤ maxAgents（≤ MAX_AGENTS 硬上限），超限一律进 queued。
 */
export function planSchedule(
  kind: TaskKind,
  budgetSufficient: boolean,
  config?: PipelineConfig,
): SchedulePlan {
  const cfg = resolvePipelineConfig(config);
  const chain: AgentKind[] =
    kind === "simple"
      ? ["designer", "worker", "assesser"]
      : ["designer", "worker", "testflight", "assesser"];
  const parallelWorkers = kind === "heavy" ? 2 : 1;

  if (!budgetSufficient || kind === "simple") {
    const all: AgentSlot[] = [];
    chain.forEach((k, i) => {
      if (k === "worker") {
        for (let w = 0; w < parallelWorkers; w++) all.push(slot("worker", w + 1, "queued"));
      } else {
        all.push(slot(k, 1, "queued"));
      }
      void i;
    });
    // serial：首位 running，其余排队。
    const slots = [{ ...all[0], status: "running" as const }];
    const queued = all.slice(1);
    return {
      mode: "serial",
      slots,
      queued,
      note: budgetSufficient
        ? `nightmare schedule: ${kind} 任务串行（无并行收益），链路 ${chain.join("→")}，上限 ${cfg.maxAgents}。`
        : `nightmare schedule: 预算不足，强制串行，链路 ${chain.join("→")} 一次跑一位，上限 ${cfg.maxAgents}。`,
    };
  }

  // 并行：designer 先行（running），worker×N + testflight 同跑位，assesser 排队待收尾。
  const running: AgentSlot[] = [slot("designer", 1, "running")];
  for (let w = 0; w < parallelWorkers; w++) running.push(slot("worker", w + 1, "running"));
  running.push(slot("testflight", 1, "running"));
  const queued: AgentSlot[] = [slot("assesser", 1, "queued"), slot("fixer", 1, "queued")];
  const slots = running.slice(0, cfg.maxAgents);
  const overflow = running.slice(cfg.maxAgents);
  // fixer 为按需 reserve：恒排队，仅 assess 返回 fix 且预算允许时才激活（见 decideAfterAssess）。
  return {
    mode: "parallel",
    slots,
    queued: [...overflow.map((s) => ({ ...s, status: "queued" as const })), ...queued],
    note:
      `nightmare schedule: ${kind} 任务并行（预算充足），` +
      `运行位 ${slots.map((s) => s.id).join(",")}，排队 ${queued.length + overflow.length} 位，上限 ${cfg.maxAgents}（硬上限 ${MAX_AGENTS}）。`,
  };
}

// ---------------------------------------------------------------- 管线状态机

/** 管线阶段：outline → work → testflight → assess → done；assess 分叉 fix / polish / stopped。 */
export type PipelineStage =
  | "outline"
  | "work"
  | "testflight"
  | "assess"
  | "fix"
  | "polish"
  | "done"
  | "stopped";

export interface AssessDecision {
  next: PipelineStage;
  /** fixer 是否激活（仅 fix && 预算允许 && 未超轮时 true）。 */
  spawnFixer: boolean;
  reason: string;
}

/**
 * assess 后决策：
 * - pass && refined → polish（恰一次）→ done。
 * - pass && !refined → done（直接通过）。
 * - !pass && fix && 预算允许 && 未超轮 → fix（激活 fixer，修完回 work）。
 * - !pass && 其他（预算不足 / 超轮）→ stopped（如实上报停止）。
 */
export function decideAfterAssess(
  verdict: AssesserVerdict,
  fixRoundsUsed: number,
  budgetSufficient: boolean,
): AssessDecision {
  const used = Number.isInteger(fixRoundsUsed) && fixRoundsUsed > 0 ? fixRoundsUsed : 0;
  if (verdict.pass) {
    if (verdict.refined) {
      return { next: "polish", spawnFixer: false, reason: "assess 通过且 refined=true：做一次 polish 后结束。" };
    }
    return { next: "done", spawnFixer: false, reason: "assess 通过：直接结束。" };
  }
  if (verdict.fix && budgetSufficient && used < MAX_FIX_ROUNDS) {
    return {
      next: "fix",
      spawnFixer: true,
      reason: `assess 未通过：激活 fixer（第 ${used + 1}/${MAX_FIX_ROUNDS} 轮），修完回 work 重跑 testflight + assess。`,
    };
  }
  return {
    next: "stopped",
    spawnFixer: false,
    reason: verdict.fix
      ? `assess 未通过但返工轮次已用尽（${used}/${MAX_FIX_ROUNDS}）：如实上报停止。`
      : "assess 未通过且预算不足：如实上报停止，不再返工。",
  };
}

/** 阶段推进表（assess 的出口由 decideAfterAssess 决定，此处只给默认后继）。 */
export function nextStage(stage: PipelineStage): PipelineStage {
  switch (stage) {
    case "outline": return "work";
    case "work": return "testflight";
    case "testflight": return "assess";
    case "fix": return "work";
    case "polish": return "done";
    case "assess": return "assess"; // 必须经 decideAfterAssess 分叉，不得直走
    case "done":
    case "stopped":
      return stage; // 终态
  }
}

// ---------------------------------------------------------------- 管线输入汇总（一次任务的结构化记录，供日志/审计）

export interface PipelineTask {
  requirement: string;
  kind: TaskKind;
  outline: string[];
  schedule: SchedulePlan;
  fork: SessionFork;
  testflight: TestflightReport[];
  verdict: AssesserVerdict | null;
  stage: PipelineStage;
  fixRoundsUsed: number;
}

/** 新建管线任务：分类 → 大纲 → 调度 → fork（顺序固定：先 fork 再 work）。 */
export function createPipelineTask(
  requirement: string,
  sessionID: string,
  usage: UsageStats,
  todos: TodoSnapshot[],
  configJson: string,
  budgetSufficient: boolean,
  pipelineConfig?: PipelineConfig,
  kindOverride?: TaskKind,
): PipelineTask {
  const kind = kindOverride ?? classifyTask(requirement);
  const { sections } = buildOutline(requirement);
  return {
    requirement: typeof requirement === "string" ? requirement.slice(0, 2000) : "",
    kind,
    outline: sections,
    schedule: planSchedule(kind, budgetSufficient, pipelineConfig),
    fork: forkSession(sessionID, usage, todos, configJson),
    testflight: [],
    verdict: null,
    stage: "outline",
    fixRoundsUsed: 0,
  };
}

// ---------------------------------------------------------------- 接线说明（Orchestrator 合入 src/index.ts，见 docs/AGENTS.md）
export const PIPELINE_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts 事件 todolist清空→assess、工具 nightmare_assess/nightmare_testflight 注册；详见 docs/AGENTS.md 接线片段。门控复用既有 disabledTools/budget，不另起。";

// 引用检查（type-only，无运行时影响）：保证跨模块机读结构一致。
export type { AssesserFinding as PipelineFinding, AssesserVerdict as PipelineVerdict };
export type { TestflightReport as PipelineTestReport };
