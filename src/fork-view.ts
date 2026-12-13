// fork-view.ts — pure builder for the user-facing "fork / session structure" view.
//
// The user asked for one visible place to inspect a session after it forked:
// the fork snapshot (todo/usage/run) plus where the session sits in the host's
// session tree (parent, subagent children, native fork source).
//
// Pure: no IO, no timers, no host calls. The caller supplies the session rows
// from `session.list`; this module only shapes them. Honesty rules:
// - No fork data → `hasFork: false` (never zero-filled as a real snapshot).
// - Cycles in parentID/forkSessionID cannot hang: visited ids are tracked.
// - The tree is capped; truncation is reported, not silently dropped.

import type { SessionUsageLike } from "./subtree-usage.js"

/** One host session row as far as this view cares. */
export interface ForkViewSession extends SessionUsageLike {
  title?: string
  /** Native host fork source (Session.Info.fork.sessionID). */
  forkSessionID?: string | null
}

export interface ForkSnapshotSummary {
  hasFork: boolean
  runID: string | null
  stage: string | null
  takenAt: string | null
  /** Items in the fork's todo snapshot (not the current list). */
  todoTotal: number
  todoDone: number
  tokens: number
  usd: number
  truncated: boolean
}

export interface ForkTreeNode {
  id: string
  /** Short display ref (last 4 chars, masked). */
  short: string
  title: string
  parentID: string | null
  forkSessionID: string | null
  /** Negative = ancestor, 0 = current session, positive = descendant. */
  depth: number
  current: boolean
  /** A delegated child session (parentID, not a native fork). */
  subagent: boolean
}

export interface ForkView {
  sessionID: string
  isSubagent: boolean
  parentID: string | null
  fork: ForkSnapshotSummary
  tree: ForkTreeNode[]
  /** True when the tree was capped at MAX_TREE_NODES. */
  truncated: boolean
  note: string
}

export const MAX_TREE_NODES = 50

/** Minimal fork shape accepted from RunRecord.fork / the fork cache. */
export interface ForkViewFork {
  takenAt?: string
  todos?: Array<{ title?: string; done?: boolean }>
  usage?: { tokens?: number; usd?: number }
  truncated?: boolean
}

export interface ForkViewRun {
  runID?: string
  stage?: string
}

export interface ForkViewInput {
  sessionID: string
  isSubagent: boolean
  run: ForkViewRun | null
  fork: ForkViewFork | null
  sessions: readonly ForkViewSession[]
}

function shortRef(id: string): string {
  const s = String(id ?? "")
  if (!s) return "…"
  return s.length <= 4 ? `…${s}` : `…${s.slice(-4)}`
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function cleanTitle(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 80) : ""
}

/** Build the connected component around `sessionID` (ancestors + descendants). */
function buildTree(sessionID: string, sessions: readonly ForkViewSession[]): { nodes: ForkTreeNode[]; truncated: boolean } {
  const byID = new Map<string, ForkViewSession>()
  for (const s of sessions) if (s && typeof s.id === "string" && s.id) byID.set(s.id, s)
  const parentOf = (s: ForkViewSession): string | null =>
    typeof s.parentID === "string" && s.parentID ? s.parentID : null
  const forkOf = (s: ForkViewSession): string | null =>
    typeof s.forkSessionID === "string" && s.forkSessionID ? s.forkSessionID : null

  // children index over both edge kinds; `fork` edges are reported separately.
  const children = new Map<string, string[]>()
  for (const s of byID.values()) {
    const p = parentOf(s)
    if (p) {
      const arr = children.get(p) ?? []
      arr.push(s.id)
      children.set(p, arr)
    }
    const f = forkOf(s)
    if (f && f !== p) {
      const arr = children.get(f) ?? []
      arr.push(s.id)
      children.set(f, arr)
    }
  }

  const nodeOf = (id: string, depth: number): ForkTreeNode | null => {
    const s = byID.get(id)
    if (!s) return null
    const p = parentOf(s)
    const f = forkOf(s)
    return {
      id,
      short: shortRef(id),
      title: cleanTitle(s.title),
      parentID: p,
      forkSessionID: f,
      depth,
      current: id === sessionID,
      subagent: !!p && !f,
    }
  }

  // Reserve one slot for the current session and keep its nearest ancestors.
  const sourceOf = (id: string): string | null => {
    const row = byID.get(id)
    return row ? parentOf(row) ?? forkOf(row) : null
  }
  const ancestors: string[] = []
  const seen = new Set<string>([sessionID])
  let truncated = false
  let cursor = sourceOf(sessionID)
  while (cursor && byID.has(cursor) && !seen.has(cursor)) {
    if (seen.size >= MAX_TREE_NODES) {
      truncated = true
      break
    }
    seen.add(cursor)
    ancestors.push(cursor)
    cursor = sourceOf(cursor)
  }
  ancestors.reverse()

  // Descendants: BFS from the current session; depth is the graph distance
  // (a grandchild is depth 2 even when a sibling was visited in between).
  const descendants: Array<{ id: string; depth: number }> = []
  const queue: Array<{ id: string; depth: number }> = [{ id: sessionID, depth: 0 }]
  walk: for (const { id, depth } of queue) {
    for (const child of children.get(id) ?? []) {
      if (seen.has(child)) continue
      if (seen.size >= MAX_TREE_NODES) {
        truncated = true
        break walk
      }
      seen.add(child)
      descendants.push({ id: child, depth: depth + 1 })
      queue.push({ id: child, depth: depth + 1 })
    }
  }

  const ordered: Array<{ id: string; depth: number }> = [
    ...ancestors.map((id, i) => ({ id, depth: i - ancestors.length })),
    { id: sessionID, depth: 0 },
    ...descendants,
  ]
  const nodes = ordered
    .map((n) => nodeOf(n.id, n.depth))
    .filter((n): n is ForkTreeNode => n !== null)
  return { nodes, truncated }
}

/** Build the whole view. Pure; every unknown stays explicit. */
export function buildForkView(input: ForkViewInput): ForkView {
  const sessionID = typeof input.sessionID === "string" ? input.sessionID : ""
  const sessions = Array.isArray(input.sessions) ? input.sessions : []
  const current = sessions.find((s) => s && s.id === sessionID) ?? null
  const parentID = current && typeof current.parentID === "string" && current.parentID ? current.parentID : null

  const fork = input.fork
  const hasFork = !!fork
  const todos = Array.isArray(fork?.todos) ? (fork?.todos ?? []) : []
  const todoDone = todos.filter((t) => t && t.done === true).length
  const summary: ForkSnapshotSummary = {
    hasFork,
    runID: typeof input.run?.runID === "string" && input.run.runID ? input.run.runID : null,
    stage: typeof input.run?.stage === "string" && input.run.stage ? input.run.stage : null,
    takenAt: typeof fork?.takenAt === "string" && fork.takenAt ? fork.takenAt : null,
    todoTotal: todos.length,
    todoDone,
    tokens: finite(fork?.usage?.tokens),
    usd: finite(fork?.usage?.usd),
    truncated: fork?.truncated === true,
  }

  const tree = buildTree(sessionID, sessions)
  let note = ""
  if (input.isSubagent) {
    note = "subagent session: forks are disabled here (only the user's own session can fork)."
  } else if (!hasFork) {
    note = "not forked yet: no snapshot to show. Confirm the fork prompt (or call nightmare_todo_fork with confirm:true) to create one."
  } else {
    note = "fork snapshot + host session tree (parent, subagent children, native fork source)."
  }

  return {
    sessionID,
    isSubagent: input.isSubagent === true,
    parentID,
    fork: summary,
    tree: tree.nodes,
    truncated: tree.truncated,
    note,
  }
}
