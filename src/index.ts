import { Plugin } from "@opencode/plugin"
import { NIGHTMARE_RPC } from "./settings-rpc.js"
import { buildNightmare } from "./server/runtime.js"
import { asRecord, safeJson, toToolResult } from "./server/contracts.js"
import { listen } from "./server/events.js"
import { registerCommands } from "./server/commands.js"
import { attachSessionHooks } from "./server/session-hooks.js"

export { recordUsage, estimateTokens } from "./usage.js"
export * from "./server/config.js"
export * from "./server/policy.js"
export { listHostAgents, listHostSessions, readOpencodeProviderTargets, maybeCompact, type CompactResult } from "./server/host.js"
export { isSessionDisabled, setSessionDisabled } from "./server/settings.js"
export { commitPreview } from "./server/repo-tools.js"
export { attachSessionHooks, type SessionHookTarget } from "./server/session-hooks.js"
export {
  todoStore, runTodoStateOf, beginAutoRun, takeAutoRunPrompt, rearmAutoRunPrompt,
  clearAutoRun, autoAssessIfCleared, forkTodoSession, rollbackTodoSession,
  type TodoItem, type TodoStore, type ClearedAssessResult,
} from "./server/ledger.js"
export { buildNightmare }

export default Plugin.define({
  id: "opencode-nightmare",
  async setup(ctx) {
    const directory = ctx.location.directory
    const runtime = await buildNightmare(ctx, directory)
    await ctx.tool.transform(editor => {
      for (const [name, def] of Object.entries(runtime.tools)) {
        editor.add({
          name, description: def.description, input: def.args,
          async execute(input, context) {
            const sessionID = context.sessionID || "default"
            if (name !== "nightmare_session_control" && runtime.isSessionDisabled(sessionID)) {
              throw new Error(`nightmare: plugin is disabled for session "${sessionID}" — call nightmare_session_control with op="enable" to turn it back on.`)
            }
            return toToolResult(await runtime.tools[name].execute(asRecord(input), { directory, sessionID }))
          },
        })
      }
    })
    // The host owns tool and session identity, even if arguments contain keys
    // with these names (e.g. nightmare_session_read's target sessionID).
    await ctx.tool.hook("execute.before", event => runtime.onEvent({ event: {
      type: "tool.execute.before",
      properties: { ...asRecord(event.input), tool: event.tool, name: event.tool, sessionID: event.sessionID },
    } }))
    await ctx.tool.hook("execute.after", event => {
      const output = event.status === "completed"
        ? safeJson((event.result as { content?: unknown })?.content ?? event.result)
        : safeJson((event.error as { message?: unknown })?.message ?? event.error)
      return runtime.onEvent({ event: {
        type: "tool.execute.after",
        properties: { tool: event.tool, sessionID: event.sessionID, success: event.status === "completed",
          output, result: output, input: safeJson(event.input) },
      } })
    })
    await attachSessionHooks(ctx, runtime)
    await registerCommands(ctx, runtime)
    let registration: { dispose?: () => Promise<void> } | undefined
    try {
      registration = await ctx.rpc?.register?.(NIGHTMARE_RPC, runtime.rpcHandlers)
    } catch { console.warn("nightmare: host RPC unavailable, tools remain active") }
    const controller = new AbortController()
    void listen(ctx, runtime, controller.signal)
    return async () => {
      controller.abort()
      runtime.invalidate()
      await registration?.dispose?.()
    }
  },
})
