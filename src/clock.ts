// src/clock.ts — 单调时钟限时工具（clock lane，纯逻辑、零运行时依赖）。
//
// 用途：用户提需求时接收 AI 可设定时器（若需求要求限时完成）；
// 工作 AI 能实时查剩余（remaining 查询时现算差值）。
//
// 约束：无常驻、无定时器（绝不使用 setTimeout / setInterval / watchers）、
// 无 IO、无 host 调用；仅 Node 内置 Date.now()（单调时钟语义按挂钟读取，
// 查询时现算，4G 低内存友好）。内存 guard：Map ≤ 50 sessions LRU，
// 进程重启清零（无持久化）。超时绝不自动杀任务：remaining 只报告，
// 是否停止由 budget / assessor 门决定（见 docs/CLOCK.md §5）。

export interface DeadlineRecord {
  /** 到期时刻（ms epoch，Date.now() 语义）。 */
  deadlineAt: number;
  /** 可选标签（≤128 字符，list 可见）。 */
  label?: string;
  /** 可选运行 id（≤64 字符，set/remaining 可见，list 不泄漏）。 */
  runID?: string;
}

export interface SetDeadlineInput {
  /** 相对毫秒（>0，≤30 天）。与 atEpochMs 二选一；同时给以 atEpochMs 为准。 */
  afterMs?: unknown;
  /** 绝对到期时刻（ms epoch，有限数；允许过去时刻=立即超时）。 */
  atEpochMs?: unknown;
  label?: unknown;
  runID?: unknown;
  /** 覆盖写确认：已有 deadline 时必须显式 true，否则 throw（防误覆盖）。 */
  confirm?: unknown;
}

export interface SetDeadlineResult {
  sessionID: string;
  deadlineAt: number;
  /** 是否覆盖了旧 deadline。 */
  overwritten: boolean;
  /** signed 差值 = deadlineAt - now（负值 = 已超时）。 */
  remainingMs: number;
  overdue: boolean;
  human: string;
  label?: string;
  runID?: string;
}

export interface RemainingResult {
  sessionID: string;
  /** false = 该会话未设置限时（remainingMs=0，human 说明未设置）。 */
  exists: boolean;
  deadlineAt: number | null;
  /** signed 差值 = deadlineAt - now（负值 = 已超时；不存在时为 0）。 */
  remainingMs: number;
  overdue: boolean;
  human: string;
  label?: string;
  runID?: string;
}

export interface ClockListItem {
  sessionID: string;
  label?: string;
  /** signed 差值（负值 = 已超时）。 */
  remainingMs: number;
  overdue: boolean;
  human: string;
}

/** Map 上限（LRU，超限淘汰最久未访问）。 */
export const MAX_CLOCK_SESSIONS = 50;
/** afterMs 上限：30 天（防误写 absurd 值）。 */
export const MAX_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

const deadlineBySession = new Map<string, DeadlineRecord>();

function normalizeSessionID(sessionID: string): string {
  return typeof sessionID === "string" && sessionID ? sessionID : "default";
}

function touch(id: string): DeadlineRecord | undefined {
  const v = deadlineBySession.get(id);
  if (v !== undefined) {
    // LRU：访问即刷新 recency。
    deadlineBySession.delete(id);
    deadlineBySession.set(id, v);
  }
  return v;
}

function insertCapped(id: string, rec: DeadlineRecord): void {
  if (deadlineBySession.has(id)) deadlineBySession.delete(id);
  deadlineBySession.set(id, rec);
  while (deadlineBySession.size > MAX_CLOCK_SESSIONS) {
    const oldest = deadlineBySession.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    deadlineBySession.delete(oldest);
  }
}

function cleanLabel(v: unknown): string | undefined {
  if (typeof v !== "string" || !v) return undefined;
  return v.slice(0, 128);
}

function cleanRunID(v: unknown): string | undefined {
  if (typeof v !== "string" || !v) return undefined;
  return v.slice(0, 64);
}

/** 人读文案：还剩 X / 已超时 X（小时/分/秒中文，机读另看 remainingMs/overdue）。 */
export function formatClockHuman(remainingMs: number): string {
  const overdue = remainingMs < 0;
  const totalSec = Math.floor(Math.abs(remainingMs) / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const prefix = overdue ? "已超时" : "还剩";
  if (h > 0) {
    const mid = m > 0 ? `${m}分` : "";
    const tail = s > 0 ? `${s}秒` : "";
    return `${prefix}${h}小时${mid}${tail}`.replace(/(小时)$/, "小时整").trim();
  }
  if (m > 0) {
    return s > 0 ? `${prefix}${m}分${s}秒` : `${prefix}${m}分钟`;
  }
  return `${prefix}${s}秒`;
}

function resolveDeadlineAt(input: SetDeadlineInput): number {
  const now = Date.now();
  const atRaw = typeof input.atEpochMs === "number" ? input.atEpochMs : Number(input.atEpochMs);
  if (input.atEpochMs !== undefined && input.atEpochMs !== null && (input.atEpochMs as unknown) !== "") {
    if (!Number.isFinite(atRaw)) throw new Error("nightmare: clock atEpochMs 非法（须为有限 ms epoch）。");
    return Math.floor(atRaw);
  }
  const afterRaw = typeof input.afterMs === "number" ? input.afterMs : Number(input.afterMs);
  if (!Number.isFinite(afterRaw) || afterRaw <= 0) {
    throw new Error("nightmare: clock 须给 afterMs（>0）或 atEpochMs（有限 ms epoch）二选一。");
  }
  if (afterRaw > MAX_AFTER_MS) {
    throw new Error(`nightmare: clock afterMs 超限（>${MAX_AFTER_MS}ms=30 天，请拆阶段设 timer）。`);
  }
  return now + Math.floor(afterRaw);
}

/**
 * 设定限时（覆盖写须 confirm:true，否则 throw 防误覆盖）。
 * 无 setTimeout/setInterval：只存 deadlineAt，剩余查询时现算。
 */
export function setDeadline(sessionID: string, input: SetDeadlineInput): SetDeadlineResult {
  const sid = normalizeSessionID(sessionID);
  const deadlineAt = resolveDeadlineAt(input ?? {});
  const existed = deadlineBySession.has(sid);
  if (existed && (input as { confirm?: unknown }).confirm !== true) {
    throw new Error(
      `nightmare: session "${sid}" 已有限时（覆盖写须显式 confirm:true 防误覆盖；先 nightmare_clock_get 查剩余，或带 confirm:true 重设）。`,
    );
  }
  const rec: DeadlineRecord = { deadlineAt };
  const label = cleanLabel((input as { label?: unknown }).label);
  const runID = cleanRunID((input as { runID?: unknown }).runID);
  if (label !== undefined) rec.label = label;
  if (runID !== undefined) rec.runID = runID;
  insertCapped(sid, rec);
  const now = Date.now();
  const remainingMs = deadlineAt - now;
  const overdue = remainingMs < 0;
  return {
    sessionID: sid,
    deadlineAt,
    overwritten: existed,
    remainingMs,
    overdue,
    human: formatClockHuman(remainingMs),
    ...(label !== undefined ? { label } : {}),
    ...(runID !== undefined ? { runID } : {}),
  };
}

/** 查询剩余（现算差值；不存在返回 exists:false，不抛）。 */
export function remaining(sessionID: string): RemainingResult {
  const sid = normalizeSessionID(sessionID);
  const rec = touch(sid);
  if (!rec) {
    return {
      sessionID: sid,
      exists: false,
      deadlineAt: null,
      remainingMs: 0,
      overdue: false,
      human: `会话"${sid}"未设置限时（先 nightmare_clock_set 设定）。`,
    };
  }
  const diff = rec.deadlineAt - Date.now();
  return {
    sessionID: sid,
    exists: true,
    deadlineAt: rec.deadlineAt,
    remainingMs: diff,
    overdue: diff < 0,
    human: formatClockHuman(diff),
    ...(rec.label !== undefined ? { label: rec.label } : {}),
    ...(rec.runID !== undefined ? { runID: rec.runID } : {}),
  };
}

/** 清除限时（幂等；不存在返回 cleared:false，不抛）。 */
export function clearDeadline(sessionID: string): { sessionID: string; cleared: boolean } {
  const sid = normalizeSessionID(sessionID);
  const cleared = deadlineBySession.delete(sid);
  return { sessionID: sid, cleared };
}

/**
 * 列出全部限时（只读快照：仅 sessionID + label + 剩余-derived 字段，
 * 不泄漏 deadlineAt/runID 等无关数据；不刷新 LRU，不创建条目）。
 */
export function listDeadlines(): ClockListItem[] {
  const now = Date.now();
  const out: ClockListItem[] = [];
  for (const [sid, rec] of Array.from(deadlineBySession.entries())) {
    const diff = rec.deadlineAt - now;
    out.push({
      sessionID: sid,
      ...(rec.label !== undefined ? { label: rec.label } : {}),
      remainingMs: diff,
      overdue: diff < 0,
      human: formatClockHuman(diff),
    });
  }
  return out;
}

/** Introspection for tests/diagnostics only. Not for hot paths. */
export function clockCount(): number {
  return deadlineBySession.size;
}

// ---------------------------------------------------------------- 工具定义工厂（Orchestrator 粘贴接线用，本模块不自注册）

export interface ClockToolDef {
  description: string;
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>;
}

function sidOf(args: Record<string, unknown>, ctx: { sessionID?: string }): string {
  const a = typeof args.sessionID === "string" && args.sessionID ? args.sessionID : "";
  return normalizeSessionID(a || (ctx?.sessionID ?? ""));
}

/**
 * 生成 clock 三工具：nightmare_clock_set / nightmare_clock_get / nightmare_clock_clear。
 * - set：设定限时（覆盖写须 confirm:true）。
 * - get：sessionID 给定时返回 remaining；省略/空（或 all:true）时返回 list（仅 sessionID+label+剩余）。
 * - clear：清除限时（幂等）。
 */
export function createClockTools(): Record<string, ClockToolDef> {
  return {
    nightmare_clock_set: {
      description: "设定会话限时（afterMs 相对毫秒或 atEpochMs 绝对时刻二选一，可附 label/runID；覆盖写须 confirm:true）。只存 deadlineAt，无定时器，剩余查询时现算。",
      args: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          afterMs: { type: "number" },
          atEpochMs: { type: "number" },
          label: { type: "string" },
          runID: { type: "string" },
          confirm: { type: "boolean" },
        },
      },
      execute: async (a, ctx) => setDeadline(sidOf(a, ctx), a as SetDeadlineInput),
    },
    nightmare_clock_get: {
      description: "查询剩余（remainingMs signed 差值 + overdue + 人读 human；超时只报告不停任务）。sessionID 省略或 all:true 时返回全量 list（仅 sessionID+label+剩余）。",
      args: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          all: { type: "boolean" },
        },
      },
      execute: async (a, ctx) => {
        if (a.all === true) return { deadlines: listDeadlines(), count: clockCount() };
        const raw = typeof a.sessionID === "string" ? a.sessionID : "";
        if (!raw && !(ctx?.sessionID ?? "")) return { deadlines: listDeadlines(), count: clockCount() };
        return remaining(sidOf(a, ctx));
      },
    },
    nightmare_clock_clear: {
      description: "清除会话限时（幂等；不存在返回 cleared:false）。",
      args: {
        type: "object",
        properties: { sessionID: { type: "string" } },
      },
      execute: async (a, ctx) => clearDeadline(sidOf(a, ctx)),
    },
  };
}

// ---------------------------------------------------------------- 接线说明（Orchestrator 合入 src/index.ts，见 docs/CLOCK.md）
export const CLOCK_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts NightmarePlugin tools 表追加 createClockTools() 的 nightmare_clock_set/get/clear（门控复用既有 disabledTools/budget，不另起；本模块不自注册）。";
