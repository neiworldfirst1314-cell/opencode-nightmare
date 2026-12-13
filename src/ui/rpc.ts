import type { Plugin } from "@opencode/plugin/tui"
import type { Rpc } from "@opencode/plugin/rpc"
import type { RpcApi } from "./types.js"

//
// Same id + method names as the server lane (`src/settings-rpc.ts`), declared
// locally so this file never pulls server runtime (node builtins, usage,
// budget, clock) into the TUI bundle. Type-only imports above are erased.
// When the server lane has registered its handlers, calls succeed; otherwise
// they reject and every surface degrades to an explicit unavailable state.

const NIGHTMARE_RPC = {
  id: "opencode-nightmare",
  methods: {
    "settings.get": {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          scope: { type: "string", enum: ["session", "global"] },
        },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    "settings.set": {
      input: { type: "object" },
      output: { type: "object" },
    },
    "status.get": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // Read-only fork snapshot + host session tree (sidebar "Fork" section).
    "fork.view": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // Per-session plugin switch (server-first; the reply must echo the value).
    "session.set": {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          disabled: { type: "boolean" },
        },
        required: ["disabled"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    "clock.clear": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // Registered tool names for the blocked-tools checklist.
    "tools.list": {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object" },
    },
    // Clears this session's usage counter/baseline + sticky hard-kill marker.
    "budget.reset": {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    "quota.get": {
      input: {
        type: "object",
        properties: { provider: { type: "string" }, json: { type: "boolean" } },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

/** Null when the host has no `client.rpc` or the shape differs — callers label unavailable. */
export function rpcOf(context: Plugin.Context): RpcApi | null {
  try {
    const client = context.client as unknown as {
      rpc?: (definition: unknown) => Record<string, unknown>
    } | null
    if (!client || typeof client.rpc !== "function") return null
    const rpc = client.rpc(NIGHTMARE_RPC)
    const statusGet = rpc["status.get"]
    if (typeof statusGet !== "function") return null
    const forkView = rpc["fork.view"]
    const settingsGet = rpc["settings.get"]
    const settingsSet = rpc["settings.set"]
    const sessionSet = rpc["session.set"]
    const clockClear = rpc["clock.clear"]
    const toolsList = rpc["tools.list"]
    const budgetReset = rpc["budget.reset"]
    const quotaGet = rpc["quota.get"]
    return {
      statusGet: (sessionID: string) =>
        (statusGet as (input: unknown) => Promise<unknown>)({ sessionID }),
      forkView:
        typeof forkView === "function"
          ? (sessionID: string) =>
              (forkView as (input: unknown) => Promise<unknown>)({ sessionID })
          : null,
      settingsGet:
        typeof settingsGet === "function"
          ? (input?: unknown) => (settingsGet as (input?: unknown) => Promise<unknown>)(input ?? {})
          : null,
      settingsSet:
        typeof settingsSet === "function"
          ? (patch: Record<string, unknown>) =>
              (settingsSet as (input: unknown) => Promise<unknown>)(patch)
          : null,
      sessionSet:
        typeof sessionSet === "function"
          ? (sessionID: string, disabled: boolean) =>
              (sessionSet as (input: unknown) => Promise<unknown>)({ sessionID, disabled })
          : null,
      clockClear:
        typeof clockClear === "function"
          ? (sessionID: string) =>
              (clockClear as (input: unknown) => Promise<unknown>)({ sessionID })
          : null,
      toolsGet:
        typeof toolsList === "function"
          ? () => (toolsList as (input: unknown) => Promise<unknown>)({})
          : null,
      budgetReset:
        typeof budgetReset === "function"
          ? (sessionID: string) =>
              (budgetReset as (input: unknown) => Promise<unknown>)({ sessionID })
          : null,
      quotaGet:
        typeof quotaGet === "function"
          ? (input?: { provider?: string; json?: boolean }) =>
              (quotaGet as (input?: unknown) => Promise<unknown>)(input ?? {})
          : null,
    }
  } catch {
    return null
  }
}
