// agents-injection.ts — render the host's REAL delegation targets into the
// orchestrator system prompt, and replace a foreign (OMO) `<Agents>` block.
//
// Why this exists
// ---------------
// oh-my-opencode-slim ships a hard-coded `<Agents>` section in the orchestrator
// agent prompt (ROLE_ROUTING_SLIM_LINES). That list goes stale the moment the
// host registry changes (agents disabled, renamed, added by another plugin).
// The nightmare lane instead reads `agent.list()` at request time and renders
// what is actually delegatable right now.
//
// Pure: no IO, no timers. The caller supplies the agent list.
//
// Honesty rules:
// - An agent without a description is still listed (name only), never invented.
// - Descriptions are flattened to one line and capped; the full text stays in
//   the registry for anyone who needs it.
// - `mode` decides delegatability: "primary" agents are entry points, not
//   delegation targets. Unknown/missing mode is treated as delegatable unless
//   the agent is the one we are injecting into (self).

export interface AgentSummary {
  name: string
  description?: string
  /** "primary" | "subagent" | "all" (host-defined). */
  mode?: string
  hidden?: boolean
}

export interface AgentsInjectionOptions {
  /** Agent the section is injected for; never list itself. */
  self?: string
  /** Hard cap on listed agents (keeps a huge registry from bloating every request). */
  maxAgents?: number
  /** Per-description cap. */
  maxDescription?: number
}

export const AGENTS_MAX = 24
export const AGENTS_DESCRIPTION_MAX = 200
export const AGENTS_OPEN = "<Agents>"
export const AGENTS_CLOSE = "</Agents>"

/** True when this agent can be picked as a delegation target. */
export function isDelegatableAgent(agent: AgentSummary, self?: string): boolean {
  const name = (agent.name ?? "").trim()
  if (!name) return false
  if (agent.hidden === true) return false
  if (self && name === self) return false
  // Primary agents are selectable entry points, not subagents. "all"/missing
  // is treated as delegatable (older hosts did not set mode).
  if ((agent.mode ?? "").trim() === "primary") return false
  return true
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/**
 * Render the `<Agents>` block from a live registry.
 * Returns "" when nothing is delegatable (the caller then injects nothing
 * rather than a misleading empty block).
 */
export function renderAgentsSection(
  agents: AgentSummary[],
  opts: AgentsInjectionOptions = {},
): string {
  const maxAgents = Math.max(1, Math.floor(opts.maxAgents ?? AGENTS_MAX))
  const maxDescription = Math.max(0, Math.floor(opts.maxDescription ?? AGENTS_DESCRIPTION_MAX))
  const seen = new Set<string>()
  const picked: AgentSummary[] = []
  for (const agent of agents) {
    if (!isDelegatableAgent(agent, opts.self)) continue
    const name = agent.name.trim()
    if (seen.has(name)) continue
    seen.add(name)
    picked.push({ ...agent, name })
    if (picked.length >= maxAgents) break
  }
  if (picked.length === 0) return ""

  const lines = picked.map((agent) => {
    const description = flatten(agent.description ?? "")
    return description
      ? `- \`${agent.name}\` — ${clip(description, maxDescription)}`
      : `- \`${agent.name}\``
  })

  return [
    AGENTS_OPEN,
    "Delegation targets available in this host right now (read from the live agent registry, not a fixed list):",
    ...lines,
    "Pick the narrowest target that matches the work and call `subagent` with its name. A delegate starts cold: pass the paths, constraints, and acceptance check it needs. If a target is not listed here, it is not delegatable in this session.",
    AGENTS_CLOSE,
  ].join("\n")
}

/** Block matcher used to find a foreign section (OMO ships one in the prompt). */
const AGENTS_BLOCK_RE = /<Agents>[\s\S]*?<\/Agents>/g

/**
 * A delegation line inside the block. OMO renders bare `@name — desc` lines
 * (no bullet); other prompt templates use `- `name` — desc`. Accept both.
 */
const DELEGATION_LINE_RE = /^\s*(?:[-*]\s+)?[@`]/m

export function looksLikeAgentsBlock(text: string): boolean {
  const match = text.match(AGENTS_BLOCK_RE)
  if (!match) return false
  // Guard against replacing an unrelated `<Agents>` mention: the block must
  // actually contain a delegation line (a bullet with an @name or backticked name).
  return match.some((block) => DELEGATION_LINE_RE.test(block))
}

/**
 * Replace the first foreign `<Agents>` block in `text` with `section`.
 * Returns null when there is no such block, so the caller can append instead.
 * Text outside the block is untouched.
 */
export function replaceAgentsSection(text: string, section: string): string | null {
  if (!text || !section) return null
  if (!looksLikeAgentsBlock(text)) return null
  let done = false
  const next = text.replace(AGENTS_BLOCK_RE, (block) => {
    if (done) return block
    if (!DELEGATION_LINE_RE.test(block)) return block
    done = true
    return section
  })
  return done ? next : null
}

export interface AgentsInjectionResult {
  replaced: number
  appended: boolean
}

/**
 * Apply the section to a system-part array in place.
 * - Replaces the first foreign `<Agents>` block found in any part.
 * - Appends the section as its own part only when nothing was replaced
 *   (so the model always has a list, and the OMO block never coexists with it).
 */
export function injectAgentsSection(
  system: unknown[],
  agents: AgentSummary[],
  opts: AgentsInjectionOptions & { section?: string } = {},
): AgentsInjectionResult {
  const section = opts.section ?? renderAgentsSection(agents, opts)
  if (!section) return { replaced: 0, appended: false }

  let replaced = 0
  for (let index = 0; index < system.length; index += 1) {
    const part = system[index]
    const text = partText(part)
    if (text === null) continue
    const next = replaceAgentsSection(text, section)
    if (next === null) continue
    if (isTextPart(part)) part.text = next
    else system[index] = next
    replaced += 1
    break
  }
  if (replaced > 0) return { replaced, appended: false }
  system.push({ type: "text", text: section })
  return { replaced: 0, appended: true }
}

function isTextPart(part: unknown): part is { type?: string; text: string } {
  return (
    typeof part === "object" &&
    part !== null &&
    typeof (part as { text?: unknown }).text === "string"
  )
}

function partText(part: unknown): string | null {
  if (typeof part === "string") return part
  return isTextPart(part) ? part.text : null
}
