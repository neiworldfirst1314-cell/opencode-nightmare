import type { NightmareConfig } from "./config.js"

export interface ToolDef {
  description: string
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] }
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>
}

export function strArg(v: unknown, fb = ""): string { return typeof v === "string" ? v : fb }
export function numArg(v: unknown, fb: number): number {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : fb
}
export function asRecord(v: unknown): Record<string, unknown> {
  return (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

export function safeJson(v: unknown, cap = 8192): string {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v)
    return (s ?? "").slice(0, cap)
  } catch { return "" }
}

export function toToolResult(out: unknown): { content: string } {
  if (typeof out === "string") return { content: out }
  if (out && typeof out === "object" && ("content" in out || "output" in out)) {
    const r = out as { content?: unknown; output?: unknown }
    if (typeof r.content === "string") return { content: r.content }
    return { content: safeJson(r.content ?? r.output) }
  }
  return { content: safeJson(out) }
}

export type ToolGroup = Record<string, ToolDef>
export type EffectiveConfig = (sid: string) => NightmareConfig
export const sidOf = (ctx: { sessionID?: string }) => strArg(ctx.sessionID, "default")
