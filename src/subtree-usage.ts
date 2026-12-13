// subtree-usage.ts — sum a session's own usage plus every descendant session.
//
// OpenCode models a delegated subagent as a separate session with a parentID.
// The host's per-session usage snapshot (session.get / Session.Info) therefore
// only covers that one session; a parent's "spent" row silently ignores the
// many child sessions a delegation fan-out created.
//
// This module is pure: the caller fetches sessions, we just do the tree math.
// Honesty rules:
// - A node with no token/cost fields contributes nothing (it is not zero-filled
//   into a fake provider row; it simply has no measurement).
// - Cycles (corrupt parent links) cannot hang the walk: visited ids are tracked.
// - A session that is not reachable from root (different tree) is ignored.

export interface SessionTokenBucketsLike {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export interface SessionUsageLike {
  id: string
  parentID?: string | null
  tokens?: SessionTokenBucketsLike | null
  cost?: number | null
  /** Host session title (optional; read by the fork/session-structure view). */
  title?: string
  /** Native host fork source (Session.Info.fork.sessionID), when the host reports it. */
  forkSessionID?: string | null
}

export interface SubtreeUsage {
  /** Total tokens across the root and all descendants (input+output+reasoning+cache). */
  tokens: number
  /** Total provider-reported USD across the root and all descendants. */
  usd: number
  /** Number of sessions included (root included by default). */
  sessions: number
  /** Tokens contributed by descendants only (excludes root when includeRoot is on). */
  childTokens: number
  /** USD contributed by descendants only. */
  childUsd: number
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0
}

/** Sum the token buckets of one session. */
export function sessionTokens(tokens: SessionTokenBucketsLike | null | undefined): number {
  if (!tokens || typeof tokens !== "object") return 0
  return (
    finite(tokens.input) +
    finite(tokens.output) +
    finite(tokens.reasoning) +
    finite(tokens.cache?.read) +
    finite(tokens.cache?.write)
  )
}

/**
 * Sum `rootID` and every descendant reachable through `parentID`.
 * Order-independent; duplicate ids are counted once.
 */
export function subtreeUsage(
  rootID: string,
  sessions: readonly SessionUsageLike[],
  opts: { includeRoot?: boolean } = {},
): SubtreeUsage {
  const includeRoot = opts.includeRoot !== false
  const root = (rootID ?? "").trim()
  const byId = new Map<string, SessionUsageLike>()
  const children = new Map<string, string[]>()
  for (const session of sessions) {
    if (!session || typeof session.id !== "string" || !session.id) continue
    if (byId.has(session.id)) continue
    byId.set(session.id, session)
    const parent = typeof session.parentID === "string" ? session.parentID : ""
    if (!parent) continue
    const list = children.get(parent)
    if (list) list.push(session.id)
    else children.set(parent, [session.id])
  }
  if (!byId.has(root)) {
    return { tokens: 0, usd: 0, sessions: 0, childTokens: 0, childUsd: 0 }
  }

  const seen = new Set<string>()
  const queue: string[] = [root]
  let tokens = 0
  let usd = 0
  let childTokens = 0
  let childUsd = 0
  let counted = 0
  while (queue.length > 0) {
    const id = queue.shift() as string
    if (seen.has(id)) continue
    seen.add(id)
    const node = byId.get(id)
    if (!node) continue
    const nodeTokens = sessionTokens(node.tokens)
    const nodeUsd = finite(node.cost)
    const isRoot = id === root
    if (includeRoot || !isRoot) {
      tokens += nodeTokens
      usd += nodeUsd
      counted += 1
    }
    if (!isRoot) {
      childTokens += nodeTokens
      childUsd += nodeUsd
    }
    for (const child of children.get(id) ?? []) {
      if (!seen.has(child)) queue.push(child)
    }
  }
  return { tokens, usd, sessions: counted, childTokens, childUsd }
}
