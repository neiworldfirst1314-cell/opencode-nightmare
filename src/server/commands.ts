import { createQuotaTool } from "../quota.js"
import type { Nightmare } from "./runtime.js"

export async function registerCommands(ctx: unknown, built: Nightmare) {
  // Slash commands registered on the SERVER: Web/Desktop/TUI list these in
  // their "/" menu. The TUI additionally intercepts Enter for these exact
  // names and opens the native dialog (see tui.tsx); other clients get a
  // short posted note instead of silently doing nothing.
  const postCommandNote = async (sessionID: string, text: string): Promise<void> => {
    try {
      const session = (ctx as unknown as {
        session?: { prompt?: (input: unknown) => Promise<unknown> }
      }).session
      if (!session || typeof session.prompt !== "function") return
      await session.prompt.call(session, {
        sessionID,
        text,
        delivery: "steer",
        resume: false,
      })
    } catch {
      /* a command note must never fail the command */
    }
  }
  const quotaCmd = createQuotaTool()
  try {
    const command = (ctx as unknown as {
      command?: {
        transform?: (cb: (editor: { add: (def: unknown) => void }) => void) => Promise<unknown>
      }
    }).command
    if (command && typeof command.transform === "function") {
      await command.transform((editor) => {
        editor.add({
          name: "nightmare_settings_global",
          description:
            "Nightmare: edit persisted GLOBAL defaults (new sessions inherit). Opens the TUI dialog; other clients get a short note.",
          execute: async (invocation: { sessionID: string }) => {
            await postCommandNote(
              invocation.sessionID,
              "Nightmare 全局设置请在 TUI 中使用 /nightmare_settings_global 打开（命令面板 → Nightmare: GLOBAL settings）。",
            )
          },
        })
        editor.add({
          name: "nightmare_stop",
          description: "Nightmare: stop budget/context gates, Mirror and other nightmare tools for this session.",
          execute: async (invocation: { sessionID: string }) => {
            await built.rpcHandlers["session.set"]({
              sessionID: invocation.sessionID,
              disabled: true,
            })
            await postCommandNote(
              invocation.sessionID,
              "Nightmare 已为本会话停用；/nightmare-on 可恢复。",
            )
          },
        })
        editor.add({
          name: "nightmare_quota",
          description: "Nightmare: read-only provider balance/quota from the opencode-quota cache.",
          execute: async (invocation: { sessionID: string }) => {
            const report = await quotaCmd.execute({})
            await postCommandNote(invocation.sessionID, report)
          },
        })
        editor.add({
          name: "budget-refresh",
          description:
            "Clear this session's budget consumption and hard-kill marker (soft/hard limits stay unchanged).",
          execute: async (invocation: { sessionID: string }) => {
            const res = await built.rpcHandlers["budget.reset"]({
              sessionID: invocation.sessionID,
            }) as { ok?: boolean; persisted?: boolean; used?: { tokens?: number; usd?: number }; error?: string }
            const tokens = typeof res?.used?.tokens === "number" ? res.used.tokens : 0
            const usd = typeof res?.used?.usd === "number" ? res.used.usd : 0
            await postCommandNote(
              invocation.sessionID,
              res?.ok === false
                ? `预算刷新失败：${res.error ?? "unknown error"}`
                : res.persisted === false
                  ? "当前实例已重置预算，但保存失败。其他实例或重载后可能仍被锁定。"
                  : `预算消耗已清空（设定值不变）：tokens=${tokens}, usd=${usd}。`,
            )
          },
        })
      })
    }
  } catch {
    console.warn("nightmare: host command.transform unavailable — server slash commands disabled.")
  }
}
