import type { BoxRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { createEffect, createSignal, on, onMount } from "solid-js"
import { liveQuotaRows, quotaSidebarRows } from "../quota-rows.js"
import { applyPluginSwitch, clearClock, refreshCurrent } from "./actions.js"
import { runAction } from "./feedback.js"
import {
  clip, clockColor, clockLabel, compactNumber, fmtBudgetValue, fmtForkTime, fmtInt,
  fmtUsdPrecise, forkTreeText, hardLimitOff, mirrorColor, pct, shortRunID, shortSid, themeView, usageRowValue,
} from "./format.js"
import { openQuotaDialog, openStatusDialog } from "./reports.js"
import type { Runtime } from "./runtime.js"
import { editSetting, openSettingsDialog } from "./settings.js"
import { openSubagents } from "./subagents.js"
import type { Color, SettingKey, ThemeView } from "./types.js"

type Action = () => Promise<unknown>
interface Line {
  label: string
  value: string
  action?: Action
  color?: Color
  heading?: boolean
}

function Row(props: { line: Line; theme: ThemeView; runtime: Runtime }): JSX.Element {
  const [hover, setHover] = createSignal(false)
  const active = () => props.line.action && hover()
  return (
    <box width="100%" flexDirection="row" alignItems="center"
      backgroundColor={active() ? props.theme.hover : undefined}
      onMouseOver={() => setHover(true)} onMouseOut={() => setHover(false)}
      onMouseUp={(event) => {
        if (event.button !== 0 || !props.line.action || props.runtime.selection()) return
        runAction(props.line.action())
      }}
    >
      <text wrapMode="none" truncate={true} maxWidth="40%" flexShrink={0}
        fg={props.line.heading || active() ? props.theme.text : props.theme.muted}>
        {props.line.label}
      </text>
      <text flexGrow={1} flexShrink={1} minWidth={0} textAlign="right" wrapMode="none" truncate={true}
        fg={props.line.color ?? props.theme.text}>
        {props.line.value}
      </text>
      <text flexShrink={0} fg={active() ? props.theme.text : props.theme.muted}>
        {props.line.action ? " ›" : "  "}
      </text>
    </box>
  )
}

export function Sidebar(props: { runtime: Runtime; sessionID: string }): JSX.Element {
  const { runtime } = props
  const [width, setWidth] = createSignal(36)
  const [expanded, setExpanded] = createSignal(false)
  let root: BoxRenderable | undefined

  onMount(() => { void runtime.quota() })
  // Track only the route. Reads and writes inside the loaders must never
  // subscribe this effect to the very snapshots they refresh.
  createEffect(on(() => props.sessionID, (sid) => {
    setExpanded(false)
    if (!sid) return
    void runtime.status(sid, true)
    void runtime.settings(true, sid)
    void runtime.forkView(sid, true)
  }))

  const content = () => {
    const sid = props.sessionID
    const th = themeView(runtime.context.theme)
    const small = width() < 34
    const session = runtime.cache.sessions[sid]
    const snap = session?.snapshot ?? null
    const host = session?.host ?? snap?.cumulative ?? null
    const cfg = runtime.settingsSnapshot(sid)
    const lines: Line[] = []
    const row = (label: string, value: string, action?: Action, color?: Color, heading = false) => {
      lines.push({ label, value, action, color, heading })
    }
    const settings = () => openSettingsDialog(runtime, sid)
    const edit = (key: SettingKey) => () => editSetting(runtime, key, sid)
    const report = () => openStatusDialog(runtime)
    const refresh = () => refreshCurrent(runtime, sid)
    const failed = session?.phase === "error"
    const connection = failed ? (snap ? "stale" : "offline") : snap ? "live" : "syncing…"
    let state = ""
    try { state = runtime.context.data.session.status(sid) } catch { /* host still loading */ }
    row("Nightmare", [connection, !small && state, shortSid(sid)].filter(Boolean).join(" · "),
      settings, failed ? th.warning : snap ? th.success : th.muted, true)
    if (failed) row("Retry", clip(session.error, width() - 9), refresh, th.error)
    if (snap?.disabled) row("Plugin off", "denylist active", () => applyPluginSwitch(runtime, sid, false), th.warning)
    row(host ? "Host usage" : "Usage", usageRowValue(host, snap, small), report, host ? th.text : th.muted)
    if (snap) {
      const { soft, hard } = snap.budget
      row("Soft", fmtBudgetValue(soft, small ? 0 : 5), edit("budgetSoft"), soft.exceeded ? th.warning : th.text)
      row("Hard", hardLimitOff(hard) ? "off" : fmtBudgetValue(hard, small ? 0 : 5), edit("budgetHard"), hard.exceeded ? th.error : th.text)
      const { warnAt, forceAt, action } = snap.context
      row("Context", `${pct(warnAt)} / ${pct(forceAt)} · ${action}`, edit("context"))
      if (snap.todo && snap.todo.total > 0) {
        row("Todo", `${fmtInt(snap.todo.done)}/${fmtInt(snap.todo.total)} done`, undefined,
          snap.todo.done >= snap.todo.total ? th.success : th.text)
      }
      if (snap.clock.exists) row("Clear clock", clockLabel(snap.clock), () => clearClock(runtime, sid), clockColor(snap.clock, th))
    }
    const sub = snap?.subtree
    row("Subagents", host && sub?.tokens ? `${compactNumber(sub.tokens)} tok included` : "Browse all states",
      () => openSubagents(runtime, sid))
    row("Settings", cfg ? `${cfg.permissionsMode} · refine ${cfg.refineAfterAccept ? "on" : "off"}`
      : runtime.settingsError(sid) ? "unavailable · retry" : "loading…", settings)
    row(expanded() ? "▾ Details" : "▸ Details", "Quota · models · tree", async () => setExpanded(!expanded()), th.muted, true)

    if (expanded()) {
      const quota = runtime.quotaState()
      row("Quota", quota ? quota.live?.length ? "live" : "cache" : runtime.quotaError() ? "unavailable · retry" : "loading…",
        quota ? () => openQuotaDialog(runtime) : () => runtime.quota(true), th.muted, true)
      if (quota) {
        const options = { max: small ? 2 : 3 }
        const providers = quota.live?.length ? liveQuotaRows(quota.live, options) : quotaSidebarRows(quota, options)
        for (const p of providers) {
          row(p.label, p.value, () => openQuotaDialog(runtime), p.tone === "warning" ? th.warning : p.tone === "muted" ? th.muted : th.text)
        }
      }
      if (snap) {
        const time = snap.modelsAt === null ? snap.modelsSource : new Date(snap.modelsAt).toLocaleTimeString("en-US", { hour12: false })
        row("Models", snap.models.length ? time : "no model data", report, th.muted, true)
        for (const model of snap.models.slice(0, 4)) {
          row(model.modelID, `${compactNumber(model.total)} tok · ${fmtUsdPrecise(model.usd)}`, report)
        }
        if (snap.models.length > 4) row("View all", `+${snap.models.length - 4} more`, report)
        row("Compacts", fmtInt(snap.usage.compacts))
        if (!snap.clock.exists) row("Clock", "none", undefined, th.muted)
        if (!snap.todo?.total) row("Todo", snap.todo ? "0/0 done" : "unavailable", undefined, th.muted)
        row("Mirror", [snap.mirror.state, cfg?.mirrorTarget].filter(Boolean).join(" · "),
          edit("mirrorTarget"), mirrorColor(snap.mirror.state, th))
      }
      row("Rework", cfg ? `${cfg.maxFixRounds} round${cfg.maxFixRounds === 1 ? "" : "s"}` : "unavailable", edit("maxFixRounds"))
      const entry = runtime.forkViewOf(sid)
      const view = entry?.view
      if (view) {
        const tree = () => runtime.context.ui.dialog.alert({ title: "Nightmare · session tree", message: forkTreeText(view) })
        const f = view.fork
        row("Fork", f.hasFork ? `${fmtForkTime(f.takenAt) || "?"} · ${f.todoDone}/${f.todoTotal} · ${compactNumber(f.tokens)} tok`
          : view.isSubagent ? "subagent · off" : "not forked", tree, f.hasFork ? th.success : th.muted)
        row("Run", f.runID ? `${f.stage ?? "?"} · ${shortRunID(f.runID)}` : "—")
        row("Tree", `${view.tree.length} node${view.tree.length === 1 ? "" : "s"}${view.truncated ? " · capped" : ""}`, tree)
      } else if (!entry?.error) row("Tree", "loading…", undefined, th.muted)
      if (entry?.error) row(view ? "Tree stale" : "Tree", clip(entry.error, width() - 12), refresh, th.warning)
      row("Plugin", snap ? snap.disabled ? "off · turn on" : "on · turn off" : "unknown",
        snap ? () => applyPluginSwitch(runtime, sid, !snap.disabled) : undefined, snap?.disabled ? th.warning : th.text)
      row("Refresh", "From server", refresh)
    }
    return lines.map((line) => <Row line={line} theme={th} runtime={runtime} />)
  }
  return (
    <box width="100%" flexDirection="column" paddingBottom={1}
      ref={(node) => { root = node; if (node.width) setWidth(node.width) }}
      onSizeChange={() => { if (root?.width) setWidth(root.width) }}>
      {content()}
    </box>
  )
}
