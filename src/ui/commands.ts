import { applyPluginSwitch, refreshBudgetUsage, refreshCurrent } from "./actions.js"
import { toast } from "./feedback.js"
import { aboutMessage, openQuotaDialog, openStatusDialog } from "./reports.js"
import type { Runtime } from "./runtime.js"
import { openSettingsDialog } from "./settings.js"
import { openSubagents } from "./subagents.js"

type Action = () => Promise<void>

export function registerCommands(runtime: Runtime): void {
  const { keymap, ui, renderer } = runtime.context
  const toggle = async (disabled: boolean) => {
    const sid = runtime.currentSessionID()
    if (!sid) return toast(runtime, "Open a session first.", "info")
    await applyPluginSwitch(runtime, sid, disabled)
  }
  const command = (id: string, title: string, description: string, action: Action, slash?: string) => ({
    id: `nightmare.${id}`,
    title: `Nightmare: ${title}`,
    group: "nightmare",
    description,
    palette: true as const,
    ...(slash ? { slash: { name: `nightmare-${slash}` } } : {}),
    run: async () => {
      try {
        await action()
      } catch {
        toast(runtime, "Could not complete this action. Refresh and try again.", "error")
      }
    },
  })

  // The parent link must also work in child sessions in composer mode.
  const agents = command("subagents", "Open subagents", "Browse all direct children, including finished or interrupted tasks.",
    () => openSubagents(runtime), "subagents")

  const settings = command("settings", "Session settings", "Changes apply to this conversation only.",
    () => openSettingsDialog(runtime), "settings")
  const defaults = command("settings.global", "Global settings", "Save defaults for new sessions and sessions without overrides.",
    () => openSettingsDialog(runtime, undefined, "global"))
  const quota = command("quota", "Quota and balance", "Read provider balances and quota cache age.",
    () => openQuotaDialog(runtime))
  const stop = command("plugin.stop", "Stop for this session", "Pause Nightmare tools and gates. The denylist stays active.",
    () => toggle(true))
  const reset = command("budget.refresh", "Reset budget usage", "Clear usage and unblock this session without changing its limits.",
    () => refreshBudgetUsage(runtime))
  const commands = [
    agents, settings, defaults, quota, stop, reset,
    command("status", "Status report", "Show session usage, limits, models and settings.",
      () => openStatusDialog(runtime), "status"),
    command("refresh", "Refresh", "Read status, settings, session tree and quota again.",
      async () => { await refreshCurrent(runtime, runtime.currentSessionID()) }),
    command("plugin.off", "Turn off for this session", "Pause gates and Mirror. The denylist stays active.",
      () => toggle(true), "off"),
    command("plugin.on", "Turn on for this session", "Resume Nightmare for the current conversation.",
      () => toggle(false), "on"),
    command("about", "About and security", "Review privacy, configuration and server controls.",
      async () => { await ui.dialog.alert({ title: "Nightmare · configuration and security", message: aboutMessage() }) }, "about"),
    // /run_nightmare belongs to the Markdown command.
    command("runflow", "How to run /run_nightmare", "Show the steps without starting a run.", async () => {
      await ui.dialog.alert({
        title: "run_nightmare",
        message: "1. Fork the session.\n2. Split the requirement into todos with expectedOutcome.\n3. Work within budget and context limits.\n4. Assess on first clear.\n\nSee commands/run_nightmare.md for the full flow.",
      })
    }),
  ]
  // OpenCode builds the palette and slash suggestions outside base mode.
  keymap.layer(() => ({ mode: "global", commands }))

  // Server completions also leave their command text in the editor. Reuse
  // the same handlers for exact slash names and the server's legacy aliases.
  const typed = new Map<string, Action>([
    ["/nightmare_settings_global", defaults.run], ["/nightmare-settings-global", defaults.run],
    ["/nightmare_settings", settings.run],
    ["/nightmare_stop", stop.run], ["/nightmare-stop", stop.run],
    ["/nightmare_quota", quota.run], ["/nightmare-quota", quota.run],
    ["/budget-refresh", reset.run],
  ])
  for (const item of commands) {
    if (item.slash) typed.set(`/${item.slash.name}`, item.run)
  }
  keymap.layer(() => ({
    mode: "global",
    priority: 100,
    commands: [{
      bind: "return",
      run: () => {
        // Leave all dialog inputs and command-palette searches to the host.
        const mode = keymap.mode.current()
        if (/dialog|palette|modal/i.test(mode)) return false
        const editor = renderer.currentFocusedEditor
        const action = editor && typed.get(editor.plainText.trim())
        if (!editor || !action) return false
        editor.clear()
        return action()
      },
    }],
  }))
}
