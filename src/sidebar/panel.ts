// Right-rail panel builder — pure view, no IO, no timers, no state.
// Reads config + usage slots, returns a renderable SidebarView.
// Privacy: never emits credentials, full paths, or session transcript.
// Writes: none (no fs, no child_process, no network, no recordUsage call).

import type { NightmareConfig } from "../index.js"
import type { SidebarUsageSlots, SidebarView } from "./types.js"

/** Shorten a session id for display: keep last 4 chars, mask the rest. */
export function maskSessionRef(sessionID: string): string {
  const s = String(sessionID ?? "")
  if (!s) return "…"
  if (s.length <= 8) return `…${s.slice(-4)}`
  return `…${s.slice(-4)}`
}

/** Clamp any count to a safe non-negative finite integer for display. */
function safeCount(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n)
  if (!Number.isFinite(v) || v < 0) return 0
  return Math.floor(v)
}

/**
 * Build the 4-block sidebar view (pure function).
 * - settings: budget / context / disabledTools / autoCommit, read-only desensitized.
 * - todo: always empty + placeholder copy, no logic.
 * - tokens: data slot rendered as `used / limit unit`.
 * - compacts: data slot rendered as plain count.
 */
export function buildSidebarView(cfg: NightmareConfig, slots: SidebarUsageSlots): SidebarView {
  const used = safeCount(slots.tokensUsed)
  const compacts = safeCount(slots.compactCount)
  const limit = safeCount(cfg.budget.soft.limit)
  const hardLimit = safeCount(cfg.budget.hard.limit)
  const unit = cfg.budget.soft.unit
  const hardUnit = cfg.budget.hard.unit
  const warnPct = Math.round(cfg.context.warnAt * 100)
  const forcePct = Math.round(cfg.context.forceAt * 100)
  const disabled = cfg.disabledTools.length > 0 ? cfg.disabledTools.join(", ") : "(none)"

  return {
    id: "nightmare-sidebar",
    sessionRef: maskSessionRef(slots.sessionID),
    sections: [
      {
        id: "settings",
        title: "核心设置（只读）",
        rows: [
          { label: "budget", value: `${used} / ${limit} ${unit} · hard ${hardLimit} ${hardUnit}` },
          { label: "context", value: `warn ${warnPct}% · force ${forcePct}% · ${cfg.context.action}` },
          { label: "disabledTools", value: disabled },
          { label: "autoCommit", value: cfg.autoCommit ? "on" : "off" },
        ],
      },
      {
        id: "todo",
        title: "Todo",
        rows: [],
        note: "后续功能，敬请期待（占位：暂无 todo 逻辑）。",
      },
      {
        id: "tokens",
        title: "已用 Token",
        rows: [{ label: "used", value: `${used} / ${limit} ${unit}` }],
        note: "数据槽：由双轨 soft 轨（checkSoft）读入，侧栏不自行统计。",
      },
      {
        id: "compacts",
        title: "压缩次数",
        rows: [{ label: "count", value: String(compacts) }],
        note: "数据槽：由 usage/宿主压缩计数读入，侧栏不自行统计。",
      },
    ],
  }
}
