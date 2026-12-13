import { promises as fs } from "node:fs"
import type { AgentSummary } from "../agents-injection.js"
import { providersFromConfig } from "../quota-live.js"
import type { SessionUsageLike } from "../subtree-usage.js"
import type { NightmareConfig } from "./config.js"
import { isRecord } from "./contracts.js"
import * as os from "node:os"
import * as path from "node:path"

export interface CompactResult { text: string; compacted: boolean }

/** v2 SDK shape first ({ path: { id } }), legacy shape ({ sessionID }) as fallback. */
async function callSessionCompact(host: unknown, sessionID: string): Promise<void> {
  const modern = (host as { session?: { compact?: (a?: unknown) => Promise<unknown> } } | null)?.session
  if (modern && typeof modern.compact === "function") {
    let lastErr: unknown = null
    for (const arg of [{ sessionID }, { path: { id: sessionID } }]) {
      try {
        await modern.compact(arg as never)
        return
      } catch (e) { lastErr = e }
    }
    throw lastErr instanceof Error ? lastErr : new Error("nightmare: host session.compact failed in all shapes.")
  }
  const session = (host as { client?: { session?: { compact?: (a?: unknown) => Promise<unknown> } } } | null)?.client?.session
  const fn = session?.compact
  if (typeof fn !== "function") throw new Error("nightmare: host session.compact unavailable.")
  let lastErr: unknown = null
  for (const arg of [{ path: { id: sessionID } }, { sessionID }]) {
    try {
      await fn.call(session, arg as never)
      return
    } catch (e) { lastErr = e }
  }
  throw lastErr instanceof Error ? lastErr : new Error("nightmare: host session.compact failed in all shapes.")
}

/** v2 SDK shape first ({ path: { id } }), legacy shape ({ sessionID }) as fallback. */
export async function callSessionGet(host: unknown, id: string): Promise<unknown> {
  const session = (host as { client?: { session?: { get?: (a?: unknown) => Promise<unknown> } } } | null)?.client?.session
  const fn = session?.get
  if (typeof fn !== "function") throw new Error("nightmare: host session.get unavailable.")
  let lastErr: unknown = null
  for (const arg of [{ path: { id } }, { sessionID: id }]) {
    try {
      return await fn.call(session, arg as never)
    } catch (e) { lastErr = e }
  }
  throw lastErr instanceof Error ? lastErr : new Error("nightmare: host session.get failed in all shapes.")
}

type HostDomain = { list?: (a?: unknown) => Promise<unknown> } | undefined

function pickDomain(host: unknown, name: "agent" | "session"): HostDomain {
  const h = host as Record<string, { list?: (a?: unknown) => Promise<unknown> } | undefined> & {
    client?: Record<string, { list?: (a?: unknown) => Promise<unknown> } | undefined>
  }
  return (h?.[name] ?? h?.client?.[name]) as HostDomain
}

/**
 * Read the host's live agent registry as plain summaries.
 * Falls back to [] (no injection) when the API is missing — never guesses.
 */
export async function listHostAgents(host: unknown): Promise<AgentSummary[]> {
  const domain = pickDomain(host, "agent")
  const fn = domain?.list
  if (typeof fn !== "function") return []
  try {
    const raw = await fn.call(domain)
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray((raw as { data?: unknown[] } | null)?.data)
        ? ((raw as { data: unknown[] }).data)
        : []
    const out: AgentSummary[] = []
    for (const item of list) {
      if (!item || typeof item !== "object") continue
      const rec = item as Record<string, unknown>
      const name = typeof rec.name === "string" && rec.name ? rec.name : typeof rec.id === "string" ? rec.id : ""
      if (!name) continue
      out.push({
        name,
        description: typeof rec.description === "string" ? rec.description : undefined,
        mode: typeof rec.mode === "string" ? rec.mode : undefined,
        hidden: rec.hidden === true,
      })
    }
    return out
  } catch {
    return []
  }
}

/** Read the host session tree as plain rows (id/parentID/tokens/cost). */
export async function listHostSessions(host: unknown): Promise<SessionUsageLike[]> {
  const domain = pickDomain(host, "session")
  const fn = domain?.list
  if (typeof fn !== "function") return []
  let raw: unknown
  try {
    raw = await fn.call(domain, { limit: 500 })
  } catch {
    try {
      raw = await fn.call(domain)
    } catch {
      return []
    }
  }
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { data?: unknown[] } | null)?.data)
      ? ((raw as { data: unknown[] }).data)
      : []
  const out: SessionUsageLike[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== "string" || !rec.id) continue
    const fork = isRecord(rec.fork) ? rec.fork : null
    out.push({
      id: rec.id,
      parentID: typeof rec.parentID === "string" ? rec.parentID : null,
      tokens: (rec.tokens as SessionUsageLike["tokens"]) ?? null,
      cost: typeof rec.cost === "number" ? rec.cost : null,
      title: typeof rec.title === "string" ? rec.title : undefined,
      forkSessionID: fork && typeof fork.sessionID === "string" ? fork.sessionID : null,
    })
  }
  return out
}

/**
 * Resolve provider targets for the live quota probe from the host config.
 * First readable file wins: NIGHTMARE_OPENCODE_CONFIG, XDG config,
 * ~/.config, then project-level files.
 */
export async function readOpencodeProviderTargets(): Promise<ReturnType<typeof providersFromConfig>> {
  const candidates: string[] = []
  const explicit = process.env.NIGHTMARE_OPENCODE_CONFIG?.trim()
  if (explicit) candidates.push(path.resolve(explicit))
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) candidates.push(path.join(path.resolve(xdg), "opencode", "opencode.json"))
  candidates.push(path.join(os.homedir(), ".config", "opencode", "opencode.json"))
  candidates.push(path.join(process.cwd(), "opencode.json"))
  candidates.push(path.join(process.cwd(), ".opencode", "opencode.json"))
  for (const file of candidates) {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(file, "utf8"))
      return providersFromConfig(raw)
    } catch {
      /* try the next candidate */
    }
  }
  return []
}

/** Try host compact; degrade to a prompt string when the host lacks the API or every shape fails. */
export async function maybeCompact(host: unknown, cfg: NightmareConfig, sessionID: string): Promise<CompactResult> {
  if (cfg.context.action === "compact") {
    try {
      await callSessionCompact(host, sessionID)
      return { text: "nightmare: context forced → host compact invoked.", compacted: true }
    } catch { /* fall through to read-only prompt fallback below */ }
  }
  // action=ask or missing API → self-judgment prompt, no auto action (not counted).
  return { text: "nightmare: context threshold reached — please confirm: /compact now, or continue with reduced scope?", compacted: false }
}

// ---------------------------------------------------------------- disabled-tools gate (runs before execution)

export function createSessionDirectory(host: unknown) {
  // Subagent (child) sessions: their prompts are delegated tasks, not user
  // preferences. Mirror must never distill them into the shared profile.
  const subagentSessions = new Set<string>()
  /** child session id → parent session id (for subtree refreshes on completion). */
  const parentOfSubagent = new Map<string, string>()
  const markSubagentSession = (sid: string, isChild: boolean, parentID?: string): void => {
    if (!sid) return
    if (!isChild) {
      subagentSessions.delete(sid)
      parentOfSubagent.delete(sid)
      return
    }
    subagentSessions.delete(sid)
    subagentSessions.add(sid)
    if (parentID) parentOfSubagent.set(sid, parentID)
    while (subagentSessions.size > 200) {
      const oldest = subagentSessions.values().next().value as string | undefined
      if (oldest === undefined) break
      subagentSessions.delete(oldest)
      parentOfSubagent.delete(oldest)
    }
  }
  /**
   * Is this a delegated (child) session? The event map is authoritative for
   * sessions created since load; a miss falls back to the host record once and
   * caches the answer. Used to refuse forks in subagent sessions.
   */
  const isChildSession = async (sid: string): Promise<boolean> => {
    if (!sid) return false
    if (subagentSessions.has(sid)) return true
    try {
      const session = (host as { session?: { get?: (input: unknown) => Promise<unknown> } } | null)?.session
      if (!session || typeof session.get !== "function") return false
      const info = await session.get({ sessionID: sid })
      const rec = isRecord(info) ? info : null
      const parentID = rec && typeof rec.parentID === "string" ? rec.parentID : ""
      if (parentID) {
        markSubagentSession(sid, true, parentID)
        return true
      }
      markSubagentSession(sid, false)
      return false
    } catch {
      return false
    }
  }
  return { subagentSessions, parentOfSubagent, markSubagentSession, isChildSession }
}
