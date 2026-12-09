// src/agents/mirror.ts — 画像总结代理（Mirror lane，纯数据层调度逻辑，不调模型）。
//
// 触发：profile 缓冲有待总结片段时（pendingDistill(sessionID).excerptCount > 0）。
// 数据流（本模块只做调度拼装与受控回写，总结本身由模型执行）：
//   pendingDistill 包 ──buildMirrorTask──▶ 结构化总结任务 {sessionID, excerpts,
//     currentPersona, currentPrefs, target} ──模型总结──▶ applyMirrorResult ──▶
//     setPersona / mergePrefs 回写（走 10k/15k 上限，超限抛错透出，绝不截断）。
//
// 自动 Mirror（server-side，见 docs/MIRROR.md §5）：src/index.ts 的事件 drain /
// mirror.trigger RPC 经 src/settings-rpc.ts runMirrorNow 在同一父 session 内调
// ctx.session.generate 后台生成 JSON，再以 applyMirrorResult(parentSID) 直接
// 写回父会话（不建子会话）。本模块的 buildMirrorTask（片段整形）与
// applyMirrorResult（受控回写）即自动路径复用的两个原语。
//
// 约束：无常驻、无定时器、无 IO、无 host 调用；跨模块仅 import type + 画像模块
// （persona/preferences，无循环）；写仅经 setPersona/mergePrefs（上限内聚一处）。

import type { PendingDistill } from "../preferences.js";
import { setPersona, MAX_PERSONA_CHARS, PERSONA_DISTILL_HINT } from "../persona.js";
import { mergePrefs, getPrefs, MAX_PREFS_CHARS, PREFS_DISTILL_HINT } from "../preferences.js";

// ---------------------------------------------------------------- 类型

/** 总结目标：persona（人格口吻）| prefs（偏好键值）| both（两者兼顾）。 */
export type MirrorTarget = "persona" | "prefs" | "both";

/** 结构化总结任务：模型侧消费，总结后经 apply 通道回写。 */
export interface MirrorTask {
  sessionID: string;
  /** 待总结片段（oldest-first，已做上限截断，见 MAX_MIRROR_EXCERPTS）。 */
  excerpts: string[];
  excerptCount: number;
  /** 输入超限被截断时为 true（note/hint 中声明）。 */
  truncated: boolean;
  /** 当前画像快照（总结基线）。 */
  currentPersona: string;
  currentPrefs: Record<string, string>;
  target: MirrorTarget;
  /** 给模型的复制即用指令；模型总结后经 nightmare_mirror op=apply 回写。 */
  hint: string;
}

/** 模型总结产出（apply 输入）：至少给出一项，否则拒绝。 */
export interface MirrorResultInput {
  /** 新人格全文（<= 10k chars，超限由 setPersona 抛错透出）。 */
  persona?: string;
  /** 偏好更新（每值 <= 2000 chars、合并 <= 15k，超限由 mergePrefs 抛错透出）。 */
  prefs?: Record<string, string>;
}

/** 回写结论：setPersona/mergePrefs 的返回值透传（机读）。 */
export interface MirrorApplyOutcome {
  sessionID: string;
  /** 已回写的人格全文（未给 persona 时省略）。 */
  persona?: string;
  /** 回写后的合并偏好视图（未给 prefs 时省略）。 */
  prefs?: Record<string, string>;
}

export interface MirrorConfig {
  /** op=plan 未显式传 target 时的默认目标（默认 both）。 */
  defaultTarget: MirrorTarget;
}

export const DEFAULT_MIRROR_CONFIG: MirrorConfig = {
  defaultTarget: "both",
};

/**
 * 解析画像总结配置：显式参数 > NIGHTMARE_MIRROR_TARGET 环境变量 > 默认。
 * 显式参数未给出的字段才走 env；仅 persona/prefs/both 被接受。
 */
export function resolveMirrorConfig(explicit?: Partial<MirrorConfig>): MirrorConfig {
  const cfg: MirrorConfig = { ...DEFAULT_MIRROR_CONFIG, ...(explicit ?? {}) };
  if (explicit?.defaultTarget === undefined) {
    const v = (process.env.NIGHTMARE_MIRROR_TARGET ?? "").trim().toLowerCase();
    if (v === "persona" || v === "prefs" || v === "both") cfg.defaultTarget = v;
  }
  return cfg;
}

/** 任务携带片段上限（低内存 guard，上游单条 <= 500 chars，见 preferences.ts）。 */
export const MAX_MIRROR_EXCERPTS = 20;

// ---------------------------------------------------------------- 纯函数

function mustSession(sessionID: string): string {
  const s = (sessionID ?? "").trim();
  if (!s) throw new Error("mirror: sessionID is required.");
  return s;
}

function cleanTarget(t: unknown): MirrorTarget {
  return t === "persona" || t === "prefs" || t === "both" ? t : "both";
}

function hintFor(target: MirrorTarget): string {
  const base =
    "Summarize the excerpts into profile updates and write back via nightmare_mirror op=apply " +
    "(single controlled-write channel; never call persona/prefs setters directly).";
  if (target === "persona") {
    return (
      `${base} Target=persona: compress into ONE persona text (<= 10000 chars, preserve tone, ` +
      `identity and hard constraints), then apply with { persona }. Over-limit writes are refused — ` +
      `shorten and retry, never truncate silently.`
    );
  }
  if (target === "prefs") {
    return (
      `${base} Target=prefs: distill into key->value updates (each value <= 2000 chars, merged total ` +
      `<= 15000 chars; later excerpts win on conflict), then apply with { prefs }. Over-limit merges ` +
      `are refused — compress values and retry.`
    );
  }
  return (
    `${base} Target=both: update BOTH persona text (<= 10000 chars) and prefs ` +
    `(each value <= 2000 chars, merged total <= 15000 chars), then apply with { persona, prefs }. ` +
    `Over-limit writes are refused — compress and retry, never truncate silently.`
  );
}

/**
 * 拼装结构化总结任务：pendingDistill 包 + 目标 → 模型可消费的任务。
 * 纯拼接（模型做真正的压缩总结）；片段做上限截断并在 truncated 中声明。
 */
export function buildMirrorTask(pending: PendingDistill, target: MirrorTarget = "both"): MirrorTask {
  if (!pending || typeof pending !== "object") {
    throw new Error("mirror: pending distill package is required.");
  }
  const sid = mustSession(pending.sessionID);
  const t = cleanTarget(target);
  const raw = Array.isArray(pending.excerpts) ? pending.excerpts : [];
  const truncated = raw.length > MAX_MIRROR_EXCERPTS;
  const excerpts = raw
    .filter((s): s is string => typeof s === "string")
    .map((s) => (s.length > 500 ? s.slice(0, 500) : s))
    .slice(0, MAX_MIRROR_EXCERPTS);
  const persona = typeof pending.currentPersona === "string" ? pending.currentPersona : String(pending.currentPersona ?? "");
  const prefs =
    pending.currentPrefs && typeof pending.currentPrefs === "object" && !Array.isArray(pending.currentPrefs)
      ? { ...(pending.currentPrefs as Record<string, string>) }
      : {};
  return {
    sessionID: sid,
    excerpts,
    excerptCount: excerpts.length,
    truncated,
    currentPersona: persona,
    currentPrefs: prefs,
    target: t,
    hint: hintFor(t),
  };
}

// ---------------------------------------------------------------- 受控回写（唯一写通道：经 persona/preferences 模块）

/**
 * 校验并回写模型总结产出：persona 经 setPersona（10k 上限），prefs 经
 * mergePrefs（15k 上限）。空字符串 persona / 空对象 prefs 视为无效输入直接
 * 拒绝（不写）；双项同提时先预校验两项上限再统一提交，任一项超限则两项都
 * 不写（原子）。超限抛错直接透出（调用方压缩重试）。除两模块 caps 外不做
 * 任何截断。
 */
export function applyMirrorResult(sessionID: string, result: MirrorResultInput): MirrorApplyOutcome {
  const sid = mustSession(sessionID);
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("mirror: result must be an object with persona and/or prefs.");
  }
  const persona = result.persona;
  const prefs = result.prefs;
  const hasPersona = persona !== undefined;
  const hasPrefs = prefs !== undefined;
  if (!hasPersona && !hasPrefs) {
    throw new Error("mirror: nothing to apply — provide persona and/or prefs.");
  }
  // ① 空输入直接拒绝（不写）。
  if (hasPersona) {
    if (typeof persona !== "string") throw new Error("mirror: persona must be a string.");
    if (persona.length === 0) throw new Error("mirror: persona must not be empty.");
  }
  if (hasPrefs) {
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) {
      throw new Error("preferences: entries must be a string->string object.");
    }
    if (Object.keys(prefs).length === 0) throw new Error("mirror: prefs must not be empty.");
  }
  // ② 双项同提先预校验两项上限（与 persona/preferences 模块同规则，提交前只读），
  // 任一项超限即抛错、两项都不写；提交阶段 setPersona/mergePrefs 会再次校验。
  if (hasPersona && (persona as string).length > MAX_PERSONA_CHARS) {
    throw new Error(
      `${PERSONA_DISTILL_HINT} (got ${(persona as string).length} chars, max ${MAX_PERSONA_CHARS}).`,
    );
  }
  let cleaned: Record<string, string> | undefined;
  if (hasPrefs) {
    cleaned = {};
    for (const [rawK, rawV] of Object.entries(prefs as Record<string, unknown>)) {
      cleaned[cleanMirrorKey(rawK)] = cleanMirrorValue(rawV);
    }
    const merged = { ...getPrefs(sid), ...cleaned };
    let n = 0;
    for (const [k, v] of Object.entries(merged)) n += k.length + v.length + 3; // 同 preferences.ts recordSize
    if (n > MAX_PREFS_CHARS) {
      throw new Error(`${PREFS_DISTILL_HINT} (got ~${n} chars, max ${MAX_PREFS_CHARS}).`);
    }
  }
  const out: MirrorApplyOutcome = { sessionID: sid };
  if (hasPersona) {
    // Persona is the SHARED profile layer: write the global text (no session
    // override), so every session sees the same distilled identity.
    out.persona = setPersona(persona as string);
  }
  if (hasPrefs) {
    out.prefs = mergePrefs(cleaned as Record<string, string>, sid);
  }
  return out;
}

/**
 * 预校验用键清洗（同 preferences.ts mustKey 规则；提交时 mergePrefs 再次校验）。
 * 只在提交前做只读检查，不写任何模块。
 */
function cleanMirrorKey(raw: unknown): string {
  const k = typeof raw === "string" ? raw : String(raw ?? "");
  const t = k.trim();
  if (!t) throw new Error("mirror: prefs key must not be empty.");
  if (t.length > 200) throw new Error("mirror: prefs key exceeds 200 chars.");
  return t;
}

/**
 * 预校验用值清洗（同 preferences.ts cleanValue 规则；提交时 mergePrefs 再次校验）。
 * 只在提交前做只读检查，不写任何模块。
 */
function cleanMirrorValue(raw: unknown): string {
  const v = typeof raw === "string" ? raw : String(raw ?? "");
  if (!v.trim()) throw new Error("mirror: prefs value must not be empty.");
  if (v.length > 2000) throw new Error("mirror: prefs value exceeds 2000 chars — distill it first.");
  return v;
}

// ---------------------------------------------------------------- 工具定义工厂（Orchestrator 粘贴接线用，本模块不自注册）

/** 只读包：由 Orchestrator 注入 readDistill（pendingDistill 绑定）。 */
export type MirrorDistillReader = (sessionID: string) => PendingDistill;
/** 受控写：由 Orchestrator 注入 applyResult（默认 applyMirrorResult 绑定）。 */
export type MirrorResultWriter = (sessionID: string, result: MirrorResultInput) => unknown;

export interface MirrorToolDef {
  description: string;
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>;
}

/**
 * 生成 nightmare_mirror 工具定义。
 * op=plan（默认）：只读，返回 buildMirrorTask 产物供模型总结。
 * op=apply：受控写，经注入的 applyResult 回写（默认走 10k/15k 上限，超限抛错透出）。
 */
export function createMirrorTool(
  readDistill: MirrorDistillReader,
  applyResult: MirrorResultWriter,
  config?: MirrorConfig | ((sessionID: string) => MirrorConfig),
): MirrorToolDef {
  const resolveConfig = (sid: string): MirrorConfig => ({
    ...DEFAULT_MIRROR_CONFIG,
    ...(typeof config === "function" ? config(sid) : config ?? {}),
  });
  return {
    description:
      "画像总结：op=plan 返回 excerpts+当前画像的结构化总结任务（模型做压缩总结）；op=apply 将总结产出 {persona?, prefs?} 经 setPersona/mergePrefs 回写（超限抛错透出，不截断）。",
    args: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["plan", "apply"] },
        target: { type: "string", enum: ["persona", "prefs", "both"] },
        persona: { type: "string" },
        prefs: { type: "object" },
      },
    },
    execute: async (a, ctx) => {
      const sid = typeof ctx?.sessionID === "string" && ctx.sessionID ? ctx.sessionID : "default";
      const op = typeof a.op === "string" ? a.op : "plan";
      if (op === "apply") {
        const result: MirrorResultInput = {};
        if (a.persona !== undefined) result.persona = a.persona as string;
        if (a.prefs !== undefined) result.prefs = a.prefs as Record<string, string>;
        return applyResult(sid, result);
      }
      const target = cleanTarget(
        typeof a.target === "string" ? a.target : resolveConfig(sid).defaultTarget,
      );
      return buildMirrorTask(readDistill(sid), target);
    },
  };
}

// ---------------------------------------------------------------- 接线说明（Orchestrator 合入 src/index.ts，见 docs/MIRROR.md）
export const MIRROR_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts NightmarePlugin tools 表追加 nightmare_mirror（createMirrorTool 产物，readDistill 注入为 (sid) => pendingDistill(sid, getPersona(sid))，applyResult 注入为 applyMirrorResult）。门控复用既有 disabledTools/budget，不另起。";
