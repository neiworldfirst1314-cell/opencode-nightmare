import { createRunNightmareTool, isRunBindingStale, markRunAssessing, shouldTriggerRunAssess } from "../agents/pipeline.js"
import type { SessionFork } from "../agents/pipeline.js"
import { requireForkConfirm } from "../fork-confirm.js"
import { defaultTodoStore } from "../todo.js"
import type { Consent } from "./consent.js"
import { sidOf, strArg } from "./contracts.js"
import type { ToolGroup } from "./contracts.js"
import { autoAssessIfCleared, fixRoundsBySession, forkConfirmedSessions, forkTodoSession, getFixRounds, rollbackTodoSession, runBySession, runTodoStateOf, touchCappedMap } from "./ledger.js"
import { dualProbeVerdict } from "./policy.js"
import type { Settings } from "./settings.js"

export function runTools(settings: Settings, consent: Consent, isChildSession: (sid: string) => Promise<boolean>): ToolGroup {
  const { effectiveCfg, cfg, assesserCfg } = settings
  const { recordForkConsent } = consent
  return {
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
  }
}
