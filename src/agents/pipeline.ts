// src/agents/pipeline.ts — 自动管线（Pipeline lane，纯逻辑、零运行时依赖）。
//
// 无人托管全自动：用户提要求即自动工作 + 检验。
// 每次任务自动含 designer 大纲（buildOutline）+ Assesser 验收（assess）。
// 工作前先 fork 当前会话（forkSession：快照 usage/todo/配置到内存对象，支持回滚 restoreFork）。
// 自主决策调度（planSchedule：按预算与任务类型选串/并行，总 agent 数 MAX_AGENTS=5 硬上限，超限排队）。
//
// 约束：纯函数 + 内存对象，无常驻、无定时器、无 IO、无 host 调用；
// 除同仓纯逻辑模块 ../fork-confirm（fork 确认门，无 IO/无定时器）外，
// 仅 import type（assesser/testflight/usage 类型），无外部运行时依赖、无循环。

import type { AssesserFinding, AssesserVerdict } from "./assesser.js";
import type { TestflightReport } from "./testflight.js";
import type { UsageStats } from "../usage.js";
import { requireForkConfirm } from "../fork-confirm.js";

// ---------------------------------------------------------------- 并发上限（硬上限，任何调用方不得突破）

/** 全系统至多 5 个 agent 并发（硬上限）。 */
export const MAX_AGENTS = 5;
/** 单任务返工最大轮次默认值（与 assesser.MAX_FIX_ROUNDS 对齐；用户可用 maxFixRounds 覆盖）。 */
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
  /** User-configured rework ceiling (0..MAX_FIX_ROUNDS_CAP); defaults to MAX_FIX_ROUNDS. */
  maxRounds: number = MAX_FIX_ROUNDS,
): AssessDecision {
  const used = Number.isInteger(fixRoundsUsed) && fixRoundsUsed > 0 ? fixRoundsUsed : 0;
  const ceiling = Number.isInteger(maxRounds) && maxRounds >= 0 ? maxRounds : MAX_FIX_ROUNDS;
  if (verdict.pass) {
    if (verdict.refined) {
      return { next: "polish", spawnFixer: false, reason: "assess 通过且 refined=true：做一次 polish 后结束。" };
    }
    return { next: "done", spawnFixer: false, reason: "assess 通过：直接结束。" };
  }
  if (verdict.fix && budgetSufficient && used < ceiling) {
    return {
      next: "fix",
      spawnFixer: true,
      reason: `assess 未通过：激活 fixer（第 ${used + 1}/${ceiling} 轮），修完回 work 重跑 testflight + assess。`,
    };
  }
  return {
    next: "stopped",
    spawnFixer: false,
    reason: verdict.fix
      ? `assess 未通过但返工轮次已用尽（${used}/${ceiling}）：如实上报停止。`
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

// ---------------------------------------------------------------- /run_nightmare 标准工作流（纯数据层）
//
// 用户已确认流程（本文件只追加本节 + 新建 docs/RUN_NIGHTMARE.md；接线由 Orchestrator 合入 index.ts）：
//   1. 用户输入 /run_nightmare → 先 fork 备份当前会话（复用 forkSession：
//      todo 快照 + usage 快照语义，快照点在需求输入之前 → startRun / openRun）。
//   2. 用户输入需求 → 管线输出“接收提示”（buildAcceptPrompt 系统提示词模板：
//      要求产出 todo list + 最终期待成果 expectedOutcome 文本，二者绑定同一 runID
//      → acceptRequirement 做绑定校验）。
//   3. AI 正常工作：budget（soft 参考 / hard 强制）+ context 阈值门持续生效
//      （复用 index.ts 既有 dualProbe / checkContext，本模块不自造计数；
//      充足性判定只看 hard 轨 → isRunBudgetSufficient）。
//   4. todo 首次 isCleared → 触发 Assesser 对比（shouldTriggerRunAssess /
//      markRunAssessing）：实际成果 vs expectedOutcome；compare 结构
//      { match, gaps[] } 由模型填写，本模块只做数据搬运（cleanRunCompare）+
//      hard 轨预算判定（decideRunAfterCompare）。compare 前必须经 deps.todos
//      证明真实列表已清空且绑定未失效，否则拒绝且不推进 stage。
//   5. 预算充足（hard 轨）且有 gaps → fix/细化轮（沿用 MAX_FIX_ROUNDS=2，
//      applyRunDecision → fixing → resumeRunWork 回 working，decision/pass 持久化）；
//      预算用尽或 compare 通过 → 终态（done / stopped）。
//      终态报告 { runID, pass, rounds, budgetUsed } 机读：pass 只读 RunRecord.pass，
//      调用方传参不一致只标 mismatch（buildRunReport）。
//   6. 全程纯数据层：不调模型、不起 agent，无定时器、无 IO；
//      仅 import type（本文件既有三项），无新增运行时依赖、无循环。
//      RunRecord 持久化由调用方持有（index.ts 侧与 forkBySession 同类 Map），
//      本节函数全纯（含 createRunNightmareTool：状态经 args 进出，闭包内无全局缓存）。

/** run 状态机：forked → working → assessing → fixing → working … → done / stopped（终态）。 */
export type RunStage = "forked" | "working" | "assessing" | "fixing" | "done" | "stopped";

/**
 * compare/accept 时读取“会话真实 todo 列表”的最小视图（index.ts 侧注入，
 * 建议由 defaultTodoStore.getList(sid) 派生）。缺字段/读不到 → 各 op fail-closed 拒绝。
 */
export interface RunTodoState {
  /** 列表 objective 原文（accept 时须与传入 todoObjective trim 后完全相等）。 */
  objective: string;
  /** 条目总数（0 = 空列表，不算 cleared）。 */
  total: number;
  /** 非终态条目数（pending/doing；compare 要求为 0）。 */
  pending: number;
  /** 全部条目 done/skipped 且至少一条（todo.ts isCleared 语义）。 */
  cleared: boolean;
  /** 列表是否已关闭（关闭后绑定失效）。 */
  closed: boolean;
  /** todo.ts revision（仅用于识别 lineage 回退/重建，普通 setStatus 不判 stale）。 */
  revision: number;
}

/**
 * 一次 /run_nightmare 运行台账（JSON-safe，调用方持久化）。
 * todo.ts TodoList 无 metadata 字段，故 runID 绑定走双轨：
 *   (a) todo objective 前缀约定 `[run:<runID>]`（acceptRequirement 强制校验含 runID，
 *       且必须与真实列表 objective 完全一致）；
 *   (b) 本记录侧存 requirement / expectedOutcome / todoObjective / intakeRevision。
 *       注意：intakeRevision 只作 lineage 守卫（revision 回退 = 列表重建），
 *       普通 setStatus 的 revision 递增不算 stale（见 isRunBindingStale）。
 */
export interface RunRecord {
  runID: string;
  sessionID: string;
  stage: RunStage;
  /** fork 快照（startRun 时点 = 需求输入之前，复用 forkSession 语义）。 */
  fork: SessionFork;
  requirement: string | null;
  expectedOutcome: string | null;
  todoObjective: string | null;
  /** accept 时的 todo revision（null = 未绑定；仅 lineage 守卫，见 isRunBindingStale）。 */
  intakeRevision: number | null;
  /** 已用 fix/细化轮次（沿用 MAX_FIX_ROUNDS=2 上限）。 */
  rounds: number;
  /** 本轮 cleared 是否已触发过 assess（true 后不再重复触发；resumeRunWork 重置）。 */
  assessed: boolean;
  /** compare 落子时持久化的验收决策（null = 尚未落子；report 只读 record，不信调用方）。 */
  decision: RunAssessDecision | null;
  /** compare 落子时持久化的验收结论（null = 尚未落子；report.pass 只从此字段读）。 */
  pass: boolean | null;
  createdAt: string;
  updatedAt: string;
}

/** 模型填写的验收对比（实际成果 vs expectedOutcome）：match=true 即通过。 */
export interface RunCompare {
  match: boolean;
  gaps: string[];
}

/** 终态机读报告。budgetUsed 由调用方从 dualProbe 读数注入（本模块不读计数器）。 */
export interface RunFinalReport {
  runID: string;
  /** 只来自 RunRecord.pass（compare 落子持久化），与调用方传参无关。 */
  pass: boolean;
  rounds: number;
  budgetUsed: number;
  /** 调用方传入 pass 与 record 不一致时 true；report.pass 仍以 record 为准。 */
  mismatch?: boolean;
  /** mismatch 时的人读说明（明确 record 权威）。 */
  note?: string;
}

/** dualProbe 读数形状（index.ts dualProbeVerdict 产物，复用既有计数，不自造）。 */
export interface RunBudgetProbe {
  verdict: "ok" | "warn" | "stop";
  used: number;
}

export interface RunAssessDecision {
  next: "fixing" | "done" | "stopped";
  /** fixing 时恒为 false（未通过、继续返工）；终态才有验收意义。 */
  pass: boolean;
  reason: string;
}

/** runID 长度上限（字符）。 */
export const RUN_ID_MAX = 64;
/** requirement / expectedOutcome 文本上限（字符，与 createPipelineTask 需求截断对齐）。 */
export const RUN_TEXT_MAX = 2000;
/** gaps 清单上限（条，低内存 guard，超出截断）。 */
export const RUN_GAPS_MAX = 20;
/** 单条 gap 上限（字符，与 finding detail 截断对齐）。 */
export const RUN_GAP_MAX = 500;

let runCounter = 0;

/** 生成 runID（内存计数 + 时间 + 随机，与 todo.ts nextId 同风格，零依赖）。 */
export function createRunID(): string {
  runCounter = (runCounter + 1) % 0xffffff;
  const rand = Math.floor(Math.random() * 0xffffff).toString(36);
  return `run_${Date.now().toString(36)}_${runCounter.toString(36)}${rand}`.slice(0, RUN_ID_MAX);
}

function cleanRunID(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  return (s ? s : createRunID()).slice(0, RUN_ID_MAX);
}

function isRunRecordShape(run: unknown): run is RunRecord {
  const r = run as RunRecord;
  return (
    !!r && typeof r.runID === "string" && !!r.runID &&
    typeof r.sessionID === "string" && typeof r.stage === "string" &&
    !!r.fork && typeof r.fork === "object"
  );
}

function assertRunRecord(run: unknown): asserts run is RunRecord {
  if (!isRunRecordShape(run)) {
    throw new Error("nightmare run: invalid RunRecord (must come from nightmare_run start/accept).");
  }
}

/**
 * 有会话台账时只用它的最新状态；回显对象仅用于核对身份，不能恢复已失效的结论。
 * 未接入台账的独立调用方仍可显式传递 RunRecord。
 */
function resolveRunRecord(
  deps: RunNightmareDeps,
  sessionID: string,
  provided: unknown,
): RunRecord {
  if (!deps.getRun) {
    assertRunRecord(provided);
    return provided;
  }
  const stored = deps.getRun(sessionID);
  if (!stored) throw new Error("nightmare run: no run in this session ledger — call start first.");
  if (isRunRecordShape(provided) && provided.sessionID !== sessionID) {
    throw new Error("nightmare run: run.sessionID 与当前会话不一致，拒绝跨会话操作。");
  }
  const hint = provided && typeof (provided as { runID?: unknown }).runID === "string"
    ? (provided as { runID: string }).runID
    : "";
  if (hint && hint !== stored.runID) {
    throw new Error(
      `nightmare run: runID "${hint}" does not match the session ledger ` +
      `"${stored.runID}" — refusing (fail-closed).`,
    );
  }
  return stored;
}

/**
 * 建 run（fork 点 = 需求输入之前）。
 * 用法：/run_nightmare 到达瞬间调用，此时用户需求尚未输入，快照为“干净现场”。
 */
export function startRun(
  sessionID: string,
  usage: UsageStats,
  todos: TodoSnapshot[],
  configJson: string,
  runID?: string,
): RunRecord {
  return openRun(sessionID, forkSession(sessionID, usage, todos, configJson), runID);
}

/** 建 run（fork 由调用方注入：index.ts 侧传 forkTodoSession(cfg, sid) 产物，复用既有 todo/usage 快照）。 */
export function openRun(sessionID: string, fork: SessionFork, runID?: string): RunRecord {
  const sid = typeof sessionID === "string" && sessionID ? sessionID : "default";
  const now = new Date().toISOString();
  return {
    runID: cleanRunID(runID),
    sessionID: sid,
    stage: "forked",
    fork,
    requirement: null,
    expectedOutcome: null,
    todoObjective: null,
    intakeRevision: null,
    rounds: 0,
    assessed: false,
    decision: null,
    pass: null,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * “接收提示”：给接需求 AI 的系统提示词模板。
 * 要求产出 todo list + 最终期待成果 expectedOutcome 文本，二者绑定同一 runID
 * （todo objective 必须以 `[run:<runID>]` 开头，acceptRequirement 会校验）。
 */
export function buildAcceptPrompt(runID: string): string {
  const id = cleanRunID(runID);
  return [
    `nightmare /run_nightmare 接收提示（runID=${id}）：`,
    `1. 把用户需求拆成 todo list（nightmare_todo_create）：objective 必须以 "[run:${id}]" 开头，后接需求一句话；items 为可执行步骤。`,
    `2. 同时输出“最终期待成果”expectedOutcome 文本（验收对照基准：做完后逐项核对），与 todo list 绑定同一 runID=${id}，经 nightmare_run accept 登记。`,
    `3. 工作中 budget（soft 参考不阻断 / hard 强制终止）与 context 阈值门持续生效；todo 全部 done/skipped 后自动触发验收对比。`,
    `4. 验收时如实填写 compare { match, gaps[] }：实际成果与 expectedOutcome 逐项对照，有差距则 match=false 并列出 gaps，不得虚报通过。`,
  ].join("\n");
}

function assertRunTodoState(state: unknown, op: string, sessionID: string): asserts state is RunTodoState {
  const s = state as RunTodoState;
  const valid =
    !!s && typeof s === "object" &&
    typeof s.objective === "string" &&
    typeof s.cleared === "boolean" &&
    typeof s.closed === "boolean" &&
    Number.isInteger(s.total) && s.total >= 0 &&
    Number.isInteger(s.pending) && s.pending >= 0 &&
    Number.isInteger(s.revision) && s.revision >= 0;
  if (!valid) {
    throw new Error(
      `nightmare run: ${op} received an invalid todo snapshot for session "${sessionID}" ` +
      `(need { objective:string, total/pending/revision:int>=0, cleared/closed:boolean }) — refusing (fail-closed).`,
    );
  }
}

function shortText(v: string): string {
  return v.length > 120 ? `${v.slice(0, 120)}…` : v;
}

/**
 * 登记需求：绑定 requirement + expectedOutcome + todoObjective（三者同一 runID）。
 * 仅 stage=forked 可接受，且必须校验“真实 todo 列表”（由 deps.todos 注入，todoState）：
 *   - 列表必须存在（null/未注入 → 抛错，fail-closed）；
 *   - 列表未关闭；
 *   - 列表 objective 与传入 todoObjective trim 后完全相等；
 *   - todoObjective 含 runID 仅作为附加断言（防止绑定到别的 run）。
 * todoRevision 建议传 defaultTodoStore.revision(sid)，缺省时用 todoState.revision。
 */
export function acceptRequirement(
  run: RunRecord,
  requirement: string,
  expectedOutcome: string,
  todoObjective: string,
  todoRevision?: number,
  todoState?: RunTodoState | null,
): RunRecord {
  assertRunRecord(run);
  if (run.stage !== "forked") {
    throw new Error(`nightmare run: accept requires stage forked (current: ${run.stage}).`);
  }
  const req = typeof requirement === "string" ? requirement.trim() : "";
  if (!req) throw new Error("nightmare run: requirement must not be empty.");
  const out = typeof expectedOutcome === "string" ? expectedOutcome.trim() : "";
  if (!out) throw new Error("nightmare run: expectedOutcome must not be empty.");
  const obj = typeof todoObjective === "string" ? todoObjective.trim() : "";
  if (!obj) throw new Error("nightmare run: todoObjective must not be empty.");

  // 真实列表校验：缺注入/读不到一律拒绝，绝不退化为字符串包含检查。
  if (todoState === undefined) {
    throw new Error(
      "nightmare run: accept requires real todo-list verification (deps.todos injection); " +
      "no todo snapshot supplied — refusing (fail-closed).",
    );
  }
  if (todoState === null) {
    throw new Error(
      `nightmare run: accept refused — session "${run.sessionID}" has no todo list. ` +
      `Create the list with objective exactly "${shortText(obj)}" before accepting.`,
    );
  }
  assertRunTodoState(todoState, "accept", run.sessionID);
  if (todoState.closed) {
    throw new Error(
      `nightmare run: accept refused — todo list for session "${run.sessionID}" is closed; ` +
      "create a new open list and accept against it.",
    );
  }
  const listObjective = todoState.objective.trim();
  if (listObjective !== obj) {
    throw new Error(
      `nightmare run: accept refused — todoObjective does not match the real list objective. ` +
      `list="${shortText(listObjective)}" vs todoObjective="${shortText(obj)}" (must be exactly equal after trim; fail-closed).`,
    );
  }
  if (!obj.includes(run.runID)) {
    throw new Error(`nightmare run: todoObjective 必须包含 runID "${run.runID}"（形如 [run:...] 前缀），否则验收无法对齐。`);
  }
  const stateRev = Number.isInteger(todoState.revision) && todoState.revision >= 0 ? todoState.revision : null;
  const rev = typeof todoRevision === "number" && Number.isInteger(todoRevision) && todoRevision >= 0
    ? todoRevision
    : stateRev;
  return {
    ...run,
    stage: "working",
    requirement: req.slice(0, RUN_TEXT_MAX),
    expectedOutcome: out.slice(0, RUN_TEXT_MAX),
    todoObjective: obj.slice(0, RUN_TEXT_MAX),
    intakeRevision: rev,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * todo 首次 isCleared 才触发 assess：cleared 且本轮未触发过（assessed=false），
 * 且 stage 为 working/fixing。fix 轮回 working 后 assessed 已重置，可再次触发。
 */
export function shouldTriggerRunAssess(cleared: boolean, run: RunRecord): boolean {
  assertRunRecord(run);
  if (!cleared || run.assessed) return false;
  return run.stage === "working" || run.stage === "fixing";
}

/** 标记进入验收（cleared 触发后、模型填 compare 之前）。 */
export function markRunAssessing(run: RunRecord): RunRecord {
  assertRunRecord(run);
  if (run.stage !== "working" && run.stage !== "fixing") {
    throw new Error(`nightmare run: markRunAssessing requires stage working/fixing (current: ${run.stage}).`);
  }
  return { ...run, stage: "assessing", assessed: true, updatedAt: new Date().toISOString() };
}

/**
 * compare 数据搬运（清洗 only，不评判）：
 * match 严格 === true 才算通过；gaps 截断上限；match=true 时 gaps 强制清空
 * （通过 verdict 下 gaps 无意义，保持机读一致）。
 */
export function cleanRunCompare(raw: { match?: unknown; gaps?: unknown }): RunCompare {
  const match = (raw as { match?: unknown })?.match === true;
  const list = Array.isArray((raw as { gaps?: unknown })?.gaps)
    ? ((raw as { gaps?: unknown }).gaps as unknown[])
    : [];
  const gaps = match
    ? []
    : list
      .filter((g): g is string => typeof g === "string")
      .map((g) => g.trim())
      .filter((g) => g.length > 0)
      .slice(0, RUN_GAPS_MAX)
      .map((g) => g.slice(0, RUN_GAP_MAX));
  return { match, gaps };
}

/**
 * 预算充足性判定（hard 轨 only，复用 dualProbe 读数）：
 * 仅 verdict === "stop"（hard 超限）视为用尽；"warn"（soft 超限）是参考，
 * 永不阻断返工/细化。探针异常 → 保守返回 false。
 */
export function isRunBudgetSufficient(probe: RunBudgetProbe): boolean {
  try {
    return probe?.verdict === "ok" || probe?.verdict === "warn";
  } catch {
    return false;
  }
}

/**
 * compare 后决策（纯数据搬运 + hard 轨预算判定）：
 * - match=true → done（pass）。
 * - match=false 但 gaps 为空 → stopped（compare 自相矛盾：请模型补齐 gaps 后重报，本轮不计返工）。
 * - 有 gaps + hard 预算充足 + 轮次未尽 → fixing（返工，沿用 MAX_FIX_ROUNDS=2）。
 * - 有 gaps +（预算用尽 / 超轮）→ stopped（如实上报）。
 */
export function decideRunAfterCompare(
  compare: RunCompare,
  budgetSufficientHard: boolean,
  roundsUsed: number,
  /** User-configured rework ceiling; defaults to MAX_FIX_ROUNDS. */
  maxRounds: number = MAX_FIX_ROUNDS,
): RunAssessDecision {
  const used = Number.isInteger(roundsUsed) && (roundsUsed as number) > 0 ? (roundsUsed as number) : 0;
  const ceiling = Number.isInteger(maxRounds) && maxRounds >= 0 ? maxRounds : MAX_FIX_ROUNDS;
  const gaps = Array.isArray(compare?.gaps) ? compare.gaps : [];
  const match = compare?.match === true;
  if (match) {
    return { next: "done", pass: true, reason: "run assess 通过（实际成果与 expectedOutcome 一致）：终态 done。" };
  }
  if (gaps.length === 0) {
    return {
      next: "stopped",
      pass: false,
      reason: "run assess 自相矛盾（match=false 但 gaps 为空）：请模型补齐 gaps 后重报，本轮不计返工，终态 stopped 待人工复核。",
    };
  }
  if (budgetSufficientHard && used < ceiling) {
    return {
      next: "fixing",
      pass: false,
      reason: `run assess 未通过（${gaps.length} 项 gaps，hard 预算充足）：进入 fix/细化轮（第 ${used + 1}/${ceiling} 轮）。`,
    };
  }
  return {
    next: "stopped",
    pass: false,
    reason: budgetSufficientHard
      ? `run assess 未通过但返工轮次已用尽（${used}/${ceiling}）：如实上报停止。`
      : "run assess 未通过且 hard 预算用尽：如实上报停止，不再返工。",
  };
}

/**
 * 落子决策：assessing → fixing（rounds+1）/ done / stopped。
 * 决策与 pass 一并持久化进 RunRecord：report 只读 record，调用方传参不能改变结论。
 * 一致性 fail-closed：done ⇒ pass=true；fixing/stopped ⇒ pass=false；reason 必须非空。
 */
export function applyRunDecision(run: RunRecord, decision: RunAssessDecision): RunRecord {
  assertRunRecord(run);
  if (run.stage !== "assessing") {
    throw new Error(`nightmare run: applyRunDecision requires stage assessing (current: ${run.stage}).`);
  }
  if (decision.next !== "fixing" && decision.next !== "done" && decision.next !== "stopped") {
    throw new Error(`nightmare run: illegal decision next "${String((decision as { next?: unknown })?.next).slice(0, 32)}".`);
  }
  const expectedPass = decision.next === "done";
  if (decision.pass !== expectedPass) {
    throw new Error(
      `nightmare run: decision pass=${String((decision as { pass?: unknown })?.pass)} inconsistent with next="${decision.next}" ` +
      `(done ⇒ pass=true; fixing/stopped ⇒ pass=false) — refusing (fail-closed).`,
    );
  }
  const reason = typeof decision.reason === "string" ? decision.reason.trim() : "";
  if (!reason) {
    throw new Error(`nightmare run: decision reason must not be empty for next="${decision.next}" — refusing (fail-closed).`);
  }
  return {
    ...run,
    stage: decision.next,
    decision: { next: decision.next, pass: expectedPass, reason: reason.slice(0, 1000) },
    pass: expectedPass,
    rounds: decision.next === "fixing" ? run.rounds + 1 : run.rounds,
    updatedAt: new Date().toISOString(),
  };
}

/** fix 工作开始：fixing → working，并重置 assessed（下一次 cleared 可再次触发 assess）。 */
export function resumeRunWork(run: RunRecord): RunRecord {
  assertRunRecord(run);
  if (run.stage !== "fixing") {
    throw new Error(`nightmare run: resumeRunWork requires stage fixing (current: ${run.stage}).`);
  }
  return { ...run, stage: "working", assessed: false, updatedAt: new Date().toISOString() };
}

/**
 * run 绑定失效判定（stale 的精确含义）。
 *
 * run 在 accept 时绑定三件事：sessionID、todoObjective、revision lineage。
 * 本函数只在“绑定本身失效”时返回 true，且仅这四种情形：
 *   1) list 缺失/不可读（null）——原绑定列表已不存在；
 *   2) list.closed === true——列表关闭，绑定生命周期结束；
 *   3) objective 被替换（trim + RUN_TEXT_MAX 截断后不相等）；
 *   4) lineage 回退（list.revision < intakeRevision）——createList/restore 重建了列表。
 *
 * 普通进度变更（pending→doing→done/skipped 的 setStatus、updateItem、addItem）只会让
 * revision 单调递增，objective/closed 不变 → stale=false。旧判定用
 * currentRevision !== intakeRevision，会把每次 setStatus 都误报 stale（本次修复点）。
 * 未绑定（todoObjective 为 null）返回 false：没有可失效的绑定；调用方仍须先按 stage 拒绝 compare。
 */
export function isRunBindingStale(run: RunRecord, list: RunTodoState | null): boolean {
  assertRunRecord(run);
  if (run.todoObjective === null || run.todoObjective === undefined) return false;
  if (!list || typeof list !== "object") return true;
  if (list.closed === true) return true;
  const expected = run.todoObjective.trim().slice(0, RUN_TEXT_MAX);
  const actual = typeof list.objective === "string" ? list.objective.trim().slice(0, RUN_TEXT_MAX) : "";
  if (actual !== expected) return true;
  if (
    run.intakeRevision !== null && run.intakeRevision !== undefined &&
    Number.isInteger(list.revision) && list.revision < run.intakeRevision
  ) {
    return true;
  }
  return false;
}

/**
 * 兼容旧导出（旧名 isRunConclusionStale）：
 * - 传入 RunTodoState / null → 等价 isRunBindingStale（推荐形态，可判 objective/closed/重建立）。
 * - 传入 number（旧调用形态）→ revision 数字无法区分“正常进度 bump”与“objective 替换”，
 *   继续用 !== 判定就是旧 bug（正常 run 恒 stale）。因此数字形态只检测 lineage 回退
 *   （current < intakeRevision），不做“不等即 stale”；调用方应改传 deps.todos(sid) 快照。
 */
export function isRunConclusionStale(run: RunRecord, current: number | RunTodoState | null): boolean {
  assertRunRecord(run);
  if (typeof current === "number") {
    return run.intakeRevision !== null && run.intakeRevision !== undefined &&
      Number.isInteger(current) && current < run.intakeRevision;
  }
  return isRunBindingStale(run, current);
}

/**
 * 终态机读报告 { runID, pass, rounds, budgetUsed }（仅 done/stopped 可出报告）。
 * pass 只从 record.pass 读（compare 落子时持久化）；record 无 pass → 抛错（fail-closed）。
 * callerPass 仅用于核对：与 record 不一致时返回 mismatch:true + note，明确以 record 为准，
 * 不静默忽略、也不改变 report.pass。
 */
export function buildRunReport(run: RunRecord, callerPass?: boolean, budgetUsed?: number): RunFinalReport {
  assertRunRecord(run);
  if (run.stage !== "done" && run.stage !== "stopped") {
    throw new Error(`nightmare run: report requires terminal stage done/stopped (current: ${run.stage}).`);
  }
  if (run.pass !== true && run.pass !== false) {
    throw new Error(
      "nightmare run: record has no persisted verification pass (compare never applied) — " +
      "refusing report (fail-closed). Run compare first so the decision is recorded.",
    );
  }
  const recordPass = run.pass === true;
  const used = typeof budgetUsed === "number" && Number.isFinite(budgetUsed) && budgetUsed > 0
    ? Math.floor(budgetUsed)
    : 0;
  const report: RunFinalReport = { runID: run.runID, pass: recordPass, rounds: run.rounds, budgetUsed: used };
  if (typeof callerPass === "boolean" && callerPass !== recordPass) {
    report.mismatch = true;
    report.note =
      `caller pass=${callerPass} 与 record pass=${recordPass} 不一致：报告以 record 为准` +
      `（compare 落子时持久化），调用方传参不参与判定。`;
  }
  return report;
}

/** run 阶段推进表（assessing 的出口由 decideRunAfterCompare 决定，此处只给默认后继）。 */
export function nextRunStage(stage: RunStage): RunStage {
  switch (stage) {
    case "forked": return "working";
    case "working": return "assessing";
    case "fixing": return "working";
    case "assessing": return "assessing"; // 必须经 decideRunAfterCompare 分叉，不得直走
    case "done":
    case "stopped":
      return stage; // 终态
  }
}

// ---------------------------------------------------------------- run 工具工厂（Orchestrator 粘贴接线用，本模块不自注册）

export interface RunNightmareDeps {
  /** 会话 fork（index.ts 侧注入：(sid) => forkTodoSession(cfg, sid)，复用既有快照语义）。 */
  fork: (sessionID: string) => SessionFork;
  /** 预算探针（index.ts 侧注入：(sid) => dualProbeVerdict(cfg, sid)，复用既有计数）。 */
  probe: (sessionID: string) => RunBudgetProbe;
  /**
   * 真实 todo 列表读取（accept/compare 必需；缺失或返回 null → 操作 fail-closed 拒绝）。
   * 建议注入（index.ts）：
   *   todos: (sid) => {
   *     const l = defaultTodoStore.getList(sid);
   *     return l ? {
   *       objective: l.objective,
   *       total: l.items.length,
   *       pending: l.items.filter((i) => i.status !== "done" && i.status !== "skipped").length,
   *       cleared: defaultTodoStore.isCleared(sid),
   *       closed: l.closed,
   *       revision: l.revision,
   *     } : null;
   *   }
   */
  todos?: (sessionID: string) => RunTodoState | null;
  /** todo revision 读取（可选，仅 lineage 守卫；缺省时用 deps.todos(sid).revision）。 */
  revision?: (sessionID: string) => number;
  /**
   * 会话台账读取（可选）：op 未显式传 run 时回退到 index.ts 的 runBySession。
   * 台账本身就是按 sessionID 存的；没有它，compare 只能依赖调用方回显整个
   * RunRecord（模型很容易漏传，system 提示也只写了 {match, gaps[]}）。
   */
  getRun?: (sessionID: string) => RunRecord | null;
  /** Commit before returning to the event loop, in the same turn as validation. */
  saveRun?: (run: RunRecord) => void;
  maxFixRounds?: (sessionID: string) => number | undefined;
  /**
   * fork 确认开关（可选；缺省 false = 不设门，兼容旧调用方）。
   * index.ts 注入 `(sid) => effectiveCfg(sid).forkConfirm !== false`：为 true 时
   * `start` 必须显式传 `confirm: true`，否则拒绝（forkConfirm 默认开启）。
   */
  forkConfirm?: (sessionID: string) => boolean
  /**
   * 子会话判定（可选）。返回 true 时 `start` 直接拒绝：子代理会话永不 fork。
   * index.ts 注入 `(sid) => isChildSession(sid)`（事件表 + 宿主 session.get 兜底）。
   */
  isSubagent?: (sessionID: string) => boolean | Promise<boolean>;
}

export interface RunNightmareToolDef {
  description: string;
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>;
}

function runStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * 读取真实 todo 列表快照（accept/compare 的防伪前置）。
 * 未注入 deps.todos、读取抛错、返回 null、字段非法 → 一律抛错（fail-closed），绝不静默放行。
 */
function readRunTodoState(
  deps: RunNightmareDeps,
  sessionID: string,
  op: "accept" | "compare",
): RunTodoState {
  if (typeof deps.todos !== "function") {
    throw new Error(
      `nightmare run: ${op} requires deps.todos(sessionID) to verify the real todo list; ` +
      "injection missing — refusing (fail-closed).",
    );
  }
  let state: RunTodoState | null;
  try {
    state = deps.todos(sessionID);
  } catch (e) {
    throw new Error(
      `nightmare run: ${op} failed to read the todo list for session "${sessionID}": ` +
      `${e instanceof Error ? e.message : String(e)} — refusing (fail-closed).`,
    );
  }
  if (state === null || state === undefined) {
    throw new Error(`nightmare run: ${op} found no todo list for session "${sessionID}" — refusing (fail-closed).`);
  }
  assertRunTodoState(state, op, sessionID);
  return state;
}

/**
 * 生成 nightmare_run 工具定义：纯数据台账 ops（不调模型、不起 agent）。
 * 状态经 args 进出（run 对象透传），调用方（index.ts）持持久化 Map；闭包内无全局缓存。
 * ops：start（fork+建run+返回接收提示）/ accept（校验真实 todo 列表后绑定需求三件套）/
 *   compare（先证明 todo 已清空 + 绑定未失效，再搬运 match/gaps + hard 预算判定 + 落子）/
 *   resume（fix 后回 working）/ report（终态机读报告，pass 只读 record）。
 */
export function createRunNightmareTool(deps: RunNightmareDeps): RunNightmareToolDef {
  if (!deps || typeof deps.fork !== "function" || typeof deps.probe !== "function") {
    throw new Error("nightmare run: deps.fork / deps.probe are required.");
  }
  const save = (run: RunRecord): RunRecord => {
    deps.saveRun?.(run);
    return run;
  };
  return {
    description: "run_nightmare 数据台账：start 建run并返回接收提示 / accept 绑定需求+expectedOutcome+todo / compare 登记模型对比并判定去向 / resume fix后回工作态 / report 终态机读报告。不调模型、不起agent。forkConfirm 开启时 start 必须传 confirm:true（先取得用户同意）。",
    args: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["start", "accept", "compare", "resume", "report"] },
        run: { type: "object" },
        requirement: { type: "string" },
        expectedOutcome: { type: "string" },
        todoObjective: { type: "string" },
        match: { type: "boolean" },
        gaps: { type: "array", items: { type: "string" } },
        pass: { type: "boolean" },
        confirm: { type: "boolean" },
      },
      required: ["op"],
    },
    execute: async (a, ctx) => {
      const sid = typeof ctx?.sessionID === "string" && ctx.sessionID ? ctx.sessionID : "default";
      const op = (a as { op?: unknown }).op;
      if (op === "start") {
        const child = typeof deps.isSubagent === "function" ? await deps.isSubagent(sid) === true : false;
        if (child) {
          throw new Error("nightmare run: subagent sessions never fork (only the user's own session can fork).");
        }
        const gated = typeof deps.forkConfirm === "function" ? deps.forkConfirm(sid) === true : false;
        requireForkConfirm(gated, (a as { confirm?: unknown }).confirm, "nightmare_run start");
        const run = save(openRun(sid, deps.fork(sid)));
        return { run, acceptPrompt: buildAcceptPrompt(run.runID) };
      }
      const run = resolveRunRecord(deps, sid, (a as { run?: unknown }).run);
      if (run.sessionID !== sid) {
        throw new Error(`nightmare run: run.sessionID "${run.sessionID}" 与当前会话 "${sid}" 不一致，拒绝跨会话操作。`);
      }
      if (op === "accept") {
        // 必须先读真实列表：不存在/null/未注入 → acceptRequirement 抛错（fail-closed）。
        const todoState = readRunTodoState(deps, sid, "accept");
        const rev = typeof deps.revision === "function" ? deps.revision(sid) : todoState.revision;
        return {
          run: save(acceptRequirement(run, runStr(a.requirement), runStr(a.expectedOutcome), runStr(a.todoObjective), rev, todoState)),
        };
      }
      if (op === "compare") {
        if (run.todoObjective === null || run.todoObjective === undefined) {
          throw new Error(
            `nightmare run: compare refused — run "${run.runID}" has no bound todoObjective; call accept first (fail-closed).`,
          );
        }
        // 防伪前置 1：真实列表必须存在、未清空不放行（stage 不变）。
        const todoState = readRunTodoState(deps, sid, "compare");
        if (todoState.cleared !== true || todoState.total <= 0 || todoState.pending !== 0) {
          throw new Error(
            `nightmare run: compare refused — todo list for session "${sid}" is not cleared ` +
            `(cleared=${todoState.cleared}, total=${todoState.total}, pending=${todoState.pending}); ` +
            "all items must be done/skipped before a verdict; stage unchanged (fail-closed).",
          );
        }
        // 防伪前置 2：绑定失效（列表缺失/关闭/objective 替换/lineage 退回）→ 不得用旧 run 验收。
        const stale = isRunBindingStale(run, todoState);
        if (stale) {
          throw new Error(
            `nightmare run: compare refused — run "${run.runID}" todo binding is stale ` +
            "(list missing/closed/objective replaced/lineage reset); re-accept against the current list; " +
            "stage unchanged (fail-closed).",
          );
        }
        const marked = run.stage === "assessing" ? run : markRunAssessing(run);
        const compare = cleanRunCompare({
          match: (a as { match?: unknown }).match,
          gaps: (a as { gaps?: unknown }).gaps,
        });
        const probe = deps.probe(sid);
        const decision = decideRunAfterCompare(compare, isRunBudgetSufficient(probe), marked.rounds, deps.maxFixRounds?.(sid));
        return {
          run: save(applyRunDecision(marked, decision)),
          compare,
          decision,
          budget: probe,
          stale,
        };
      }
      if (op === "resume") {
        return { run: save(resumeRunWork(run)) };
      }
      if (op === "report") {
        const probe = deps.probe(sid);
        const callerPass = (a as { pass?: unknown }).pass;
        return {
          report: buildRunReport(run, typeof callerPass === "boolean" ? callerPass : undefined, probe.used),
        };
      }
      throw new Error(`nightmare run: unknown op "${String(op).slice(0, 32)}" (start|accept|compare|resume|report).`);
    },
  };
}

// ---------------------------------------------------------------- 接线说明（Orchestrator 合入 src/index.ts，见 docs/RUN_NIGHTMARE.md）
export const RUN_NIGHTMARE_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts tools 表追加 nightmare_run（createRunNightmareTool 产物：fork 注入 forkTodoSession、probe 注入 dualProbeVerdict、todos 注入 defaultTodoStore.getList 派生的 RunTodoState 快照、revision 可选仅 lineage）；RunRecord 由 index.ts 侧 Map 持久化（与 forkBySession 同模式）；todo 清空事件处经 shouldTriggerRunAssess 分流到 nightmare_assess/compare；stale 一律用 isRunBindingStale(run, deps.todos(sid)) 判定，勿再传裸 revision。门控复用既有 disabledTools/budget，不另起。";
