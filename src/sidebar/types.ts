// Sidebar view-model types (pure types, zero runtime).
// omo (oh-my-opencode-slim) compatible shape: a static view of titled sections,
// no actions, no writes. The sidebar NEVER triggers tool execution.

/** One labeled row inside a section. Value is pre-formatted display text. */
export interface SidebarRow {
  /** Row label, e.g. "budget". */
  label: string
  /** Pre-formatted display string, already desensitized. */
  value: string
}

/** One titled block in the right rail. */
export interface SidebarSection {
  /** Stable id: "settings" | "todo" | "tokens" | "compacts". */
  id: "settings" | "todo" | "tokens" | "compacts"
  /** Human-readable title. */
  title: string
  /** Rows to render. Empty array = render section note only. */
  rows: SidebarRow[]
  /** Optional footnote, e.g. todo placeholder copy. */
  note?: string
}

/** Whole right-rail view. Rendered top-to-bottom in array order. */
export interface SidebarView {
  /** Sidebar identity, matches omo.sidebar.json `id`. */
  id: "nightmare-sidebar"
  /** Shortened session ref (never full credentials / paths / transcript). */
  sessionRef: string
  /** Fixed order: settings → todo → tokens → compacts. */
  sections: [SidebarSection, SidebarSection, SidebarSection, SidebarSection]
}

/**
 * Data slots the host/orchestrator feeds in.
 * The sidebar does NOT compute these — it only renders them.
 * - tokensUsed: read from the usage interface (`checkBudget(cfg, sid).used`).
 * - compactCount: read from the host/usage interface compact counter.
 *   This skeleton keeps the slot; counting lives outside the sidebar.
 */
export interface SidebarUsageSlots {
  sessionID: string
  /** Tokens (or usd) already consumed, supplied by caller. */
  tokensUsed: number
  /** Number of session compactions so far, supplied by caller. */
  compactCount: number
}
