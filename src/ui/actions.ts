import { rpcFailure } from "./decode.js"
import { isRecord, clip, errorText } from "./format.js"
import type { Runtime } from "./runtime.js"
import { toast } from "./feedback.js"

/**
 * Per-session plugin switch (`session.set`). Server-first like the global
 * settings: the sidebar only flips after the reply confirms the requested
 * value through a strict boolean echo (`disabled` and/or `snapshot.disabled`).
 * A missing/garbled confirmation leaves the shown state untouched and says so.
 */
export async function applyPluginSwitch(
  runtime: Runtime,
  sessionID: string,
  disabled: boolean,
): Promise<void> {
  const rpc = runtime.rpc()
  if (!rpc || !rpc.sessionSet) {
    toast(runtime, "not changed — session RPC unavailable; nothing was changed", "error")
    return
  }
  let raw: unknown
  try {
    raw = await rpc.sessionSet(sessionID, disabled)
  } catch (err) {
    toast(runtime, `not confirmed — RPC error: ${clip(errorText(err), 100)} (refreshing server state)`, "error")
    void runtime.status(sessionID, true)
    return
  }
  if (!isRecord(raw) || raw.ok !== true) {
    const err = isRecord(raw) ? rpcFailure(raw) : "session.set returned a non-object reply"
    toast(runtime, `not applied — ${err}`, "error")
    void runtime.status(sessionID, true)
    return
  }
  const confirmed =
    raw.disabled === disabled || (isRecord(raw.snapshot) && raw.snapshot.disabled === disabled)
  if (!confirmed) {
    toast(runtime, "server did not confirm the switch — sidebar left unchanged", "warning")
    void runtime.status(sessionID, true)
    return
  }
  runtime.storeSessionDisabled(sessionID, disabled)
  toast(
    runtime,
    disabled
      ? "plugin off for this session — destructive denylist still enforced"
      : "plugin on for this session",
    disabled ? "warning" : "success",
  )
}

/**
 * `/budget-refresh`: ask the server to clear this session's consumption
 * counter/baseline and the sticky hard-kill marker. Configured soft/hard limits
 * are untouched. `budget.reset` is not gated by the budget hook, so it also
 * works while the session is hard-killed.
 */
export async function refreshBudgetUsage(runtime: Runtime): Promise<void> {
  const sid = runtime.currentSessionID()
  if (!sid) {
    toast(runtime, "no active session — open a session first", "info")
    return
  }
  const rpc = runtime.rpc()
  if (!rpc || !rpc.budgetReset) {
    toast(runtime, "not reset — budget RPC unavailable; nothing was changed", "error")
    return
  }
  try {
    const raw = await rpc.budgetReset(sid)
    if (!isRecord(raw) || raw.ok !== true) {
      const err = isRecord(raw) ? rpcFailure(raw) : "budget.reset returned a non-object reply"
      toast(runtime, `not reset — ${err}`, "error")
      return
    }
    if (raw.persisted === false) {
      toast(runtime, "当前实例已重置预算，但保存失败。其他实例或重载后可能仍被锁定。", "warning")
    } else {
      toast(runtime, "预算消耗已清空（soft/hard 设定值不变）", "success")
    }
    // Drain any pre-reset read before forcing a fresh budget snapshot.
    void runtime.status(sid, false).then(() => runtime.status(sid, true))
    void runtime.settings(true, sid)
  } catch (err) {
    toast(runtime, `not reset — ${clip(errorText(err), 100)}`, "error")
  }
}

export async function refreshCurrent(runtime: Runtime, sessionID: string | undefined): Promise<boolean> {
  const sid = sessionID ?? runtime.currentSessionID()
  const statusPromise = sid ? runtime.status(sid, true) : Promise.resolve(null)
  const [status, settings, quota] = await Promise.all([
    statusPromise,
    runtime.settings(true, sid),
    runtime.quota(true),
    sid ? runtime.forkView(sid, true) : Promise.resolve(null),
  ])
  const ok = (!sid || status !== null) && settings !== null
  if (ok) {
    toast(
      runtime,
      quota !== null
        ? sid
          ? "server snapshot + quota refreshed"
          : "server settings + quota refreshed"
        : sid
          ? "server snapshot refreshed (quota unavailable)"
          : "server settings refreshed (quota unavailable)",
      quota !== null ? "success" : "warning",
    )
  } else {
    const bits: string[] = []
    if (sid && !status) bits.push(`status: ${clip(runtime.statusError(sid) || "unavailable", 70)}`)
    if (!settings) bits.push(`settings: ${clip(runtime.settingsError(sid) || "unavailable", 70)}`)
    toast(runtime, `refresh incomplete — ${bits.join(" · ")}`, "warning")
  }
  return ok
}

export async function clearClock(runtime: Runtime, sessionID: string): Promise<void> {
  const rpc = runtime.rpc()
  if (!rpc || !rpc.clockClear) {
    toast(runtime, "not cleared — clock RPC unavailable", "error")
    return
  }
  const confirmed = await runtime.context.ui.dialog.confirm({
    title: "Clear session deadline?",
    message:
      "This clears the server-side clock for this session. It does not stop or kill the task; the clock is a reporting gate only.",
    label: { confirm: "clear deadline", cancel: "keep" },
  })
  if (confirmed !== true || runtime.currentSessionID() !== sessionID) return
  try {
    const raw = await rpc.clockClear(sessionID)
    if (!isRecord(raw) || raw.ok !== true) {
      const err = isRecord(raw) ? rpcFailure(raw) : "clock.clear returned a non-object"
      toast(runtime, `not cleared — ${err}`, "error")
      return
    }
    const result = isRecord(raw.result) ? raw.result : {}
    const cleared = result.cleared === true
    toast(runtime, cleared ? "server cleared the session deadline" : "server reports no deadline was set", "info")
    void runtime.status(sessionID, true)
  } catch (err) {
    toast(runtime, `not cleared — ${clip(errorText(err), 100)}`, "error")
  }
}
