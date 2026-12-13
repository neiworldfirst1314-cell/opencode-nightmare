import { Plugin } from "@opencode/plugin/tui"
import { registerCommands } from "./ui/commands.js"
import { createRuntime, emptyCache } from "./ui/runtime.js"
import { Sidebar } from "./ui/sidebar.js"

export default Plugin.define({
  id: "opencode-nightmare",
  setup(context) {
    const [cache, update] = context.storage.memory("nightmare-tui-cache-v2", { initial: emptyCache() })
    const runtime = createRuntime(context, cache, update)
    registerCommands(runtime)
    const unslot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <Sidebar runtime={runtime} sessionID={input.sessionID} />,
    })

    const finished = (sid: string) => {
      void runtime.status(sid, true)
      void runtime.forkView(sid, true)
    }
    const events = context.data
    const listeners = [
      events.on("session.usage.updated", ({ data }) => void runtime.status(data.sessionID, false)),
      events.on("session.status", ({ data }) => void runtime.status(data.sessionID, true)),
      events.on("session.idle", ({ data }) => void runtime.status(data.sessionID, true)),
      events.on("session.compaction.ended", ({ data }) => void runtime.status(data.sessionID, true)),
      events.on("session.execution.succeeded", ({ data }) => finished(data.sessionID)),
      events.on("session.execution.failed", ({ data }) => finished(data.sessionID)),
      events.on("form.replied", ({ data }) => {
        if (data.sessionID) void runtime.forkView(data.sessionID, true)
      }),
      events.on("server.connected", () => {
        const sid = runtime.currentSessionID()
        if (sid) finished(sid)
        void runtime.settings(true, sid)
      }),
    ]
    return () => {
      runtime.dispose()
      for (const remove of [...listeners, unslot]) {
        try { remove() } catch { /* host already removed this listener */ }
      }
    }
  },
})
