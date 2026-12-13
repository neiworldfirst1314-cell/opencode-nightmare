import {
  aggregateModelUsage, getHostUsage, getUsageBaseline, normalizeTokenBuckets,
  recordHostUsage, setSubtreeUsage, setUsageBaseline, totalTokenBuckets,
} from "../usage.js"
import { loadSessionState, patchSessionState } from "../session-state.js"
import { subtreeUsage } from "../subtree-usage.js"
import type { AgentSummary } from "../agents-injection.js"
import { createAssesserTool } from "../agents/assesser.js"
import { applyMirrorResult, createMirrorTool } from "../agents/mirror.js"
import type { MirrorResultInput } from "../agents/mirror.js"
import { createTestflightTool } from "../agents/testflight.js"
import { createClockTools } from "../clock.js"
import { buildForkView } from "../fork-view.js"
import type { ForkView } from "../fork-view.js"
import { getPersona, onGlobalPersonaChange, setPersona } from "../persona.js"
import { pendingDistill } from "../preferences.js"
import { loadConfig, persistConfigPatch } from "./config.js"
import { createConsent } from "./consent.js"
import type { ToolDef, ToolGroup } from "./contracts.js"
import { createGate } from "./gate.js"
import { callSessionGet, createSessionDirectory, listHostAgents, listHostSessions } from "./host.js"
import { beginAutoRun, forkBySession, rearmAutoRunPrompt, runBySession, takeAutoRunPrompt } from "./ledger.js"
import { createMirrorRuntime } from "./mirror-runtime.js"
import { dualProbeVerdict } from "./policy.js"
import { profileTools } from "./profile-tools.js"
import { createQuotaService } from "./quota-service.js"
import { repositoryTools } from "./repo-tools.js"
import { createHandlers } from "./rpc.js"
import { runTools } from "./run-tools.js"
import { sessionTools } from "./session-tools.js"
import { createSettings, isSessionDisabled } from "./settings.js"

import { createUsageSync } from "../usage-sync.js"

export type UsageSync = ReturnType<typeof hostUsage>
export type Nightmare = Awaited<ReturnType<typeof buildNightmare>>

export async function buildNightmare(host: unknown, instanceDir: string) {
  const startedAt = Date.now()
  const cfg = await loadConfig()
  // Global persona is all-session shared and must survive reconnects: seed it
  // from config, then persist any later global write (tool or Mirror) back.
  onGlobalPersonaChange(null)
  setPersona(cfg.persona ?? "")
  onGlobalPersonaChange((text) => { void persistConfigPatch({ persona: text }).catch(() => undefined) })
  const dirOf = (ctxDir?: string) =>
    ctxDir ?? (host as { directory?: string })?.directory ?? instanceDir ?? process.cwd()
  const settings = createSettings(cfg)
  const { effectiveCfg, effectiveMirrorTarget, assesserCfg } = settings
  const directory = createSessionDirectory(host)
  const { subagentSessions, parentOfSubagent, markSubagentSession, isChildSession } = directory
  const consent = createConsent(host, effectiveCfg, subagentSessions)
  const { requestAutoRunFork, resolveForkFormReply, resolveForkFormCancel } = consent
  const { triggerMirror, mirrorChildSessions, mirrorHostOf } = createMirrorRuntime(host, settings, subagentSessions, markSubagentSession)
  const usage = hostUsage(host, subagentSessions, startedAt)
  const { syncHostUsage, syncSubtreeUsage, collectModels } = usage
  const { contextGuidance, onEvent } = createGate(host, effectiveCfg, usage)
  const quota = createQuotaService(cfg)
  const dualProbe = (sid: string) => dualProbeVerdict(effectiveCfg(sid), sid)
  let agentCache: { at: number; list: AgentSummary[] } | null = null
  const hostAgents = async (): Promise<AgentSummary[]> => {
    if (agentCache && Date.now() - agentCache.at < 60_000) return agentCache.list
    const list = await listHostAgents(host)
    agentCache = { at: Date.now(), list }
    return list
  }
  /** Read-only fork snapshot + host session tree for one session. */
  const forkViewFor = async (sid: string): Promise<ForkView> => {
    const run = runBySession.get(sid) ?? null
    const rec = forkBySession.get(sid) ?? null
    const fork = rec?.pipe ?? run?.fork ?? null
    const sessions = await listHostSessions(host)
    return buildForkView({
      sessionID: sid,
      isSubagent: subagentSessions.has(sid) || sessions.some((s) => s.id === sid && !!s.parentID),
      run: run ? { runID: run.runID, stage: run.stage } : null,
      fork,
      sessions,
    })
  }

  const readDistill = (sid: string) => pendingDistill(sid, getPersona())
  const applyResult = (sid: string, r: MirrorResultInput) => applyMirrorResult(sid, r)
  const buildDynamicTools = (): Record<string, ToolDef> => ({
    nightmare_assess: createAssesserTool(dualProbe, (sid) => ({
      refineAfterAccept: effectiveCfg(sid).refineAfterAccept ?? assesserCfg.refineAfterAccept,
      maxFixRounds: effectiveCfg(sid).maxFixRounds ?? assesserCfg.maxFixRounds,
    })),
    nightmare_mirror: createMirrorTool(readDistill, applyResult, (sid) => ({
      defaultTarget: effectiveMirrorTarget(sid),
    })),
  })
  const dynamicTools = buildDynamicTools()

  const tools: ToolGroup = {}
  const groups = [
    repositoryTools(cfg, effectiveCfg, dirOf),
    sessionTools(host, settings, consent, forkViewFor),
    runTools(settings, consent, isChildSession),
    profileTools(), createClockTools(), dynamicTools,
    { nightmare_quota: quota.quotaTool, nightmare_testflight: createTestflightTool(dirOf) },
  ]
  for (const group of groups) {
    for (const [name, definition] of Object.entries(group)) {
      if (name in tools) throw new Error(`Duplicate Nightmare tool: ${name}`)
      tools[name] = definition
    }
  }
  // Registered callbacks consult current settings on every call. Never install a
  // second transform or reload the host when one conversation changes settings.
  const refreshDynamicTools = async () => {
    Object.assign(tools, buildDynamicTools())
    return { refreshed: Object.keys(dynamicTools), missing: [] as string[] }
  }
  const rpcHandlers = createHandlers(host, settings, consent, usage, quota, forkViewFor, triggerMirror, refreshDynamicTools)
  return {
    tools,
    invalidate: usage.invalidate,
    onEvent,
    rpcHandlers,
    refreshDynamicTools,
    mirrorHostOf,
    triggerMirror,
    syncHostUsage,
    syncSubtreeUsage,
    hostAgents,
    agentsInjectionEnabled: () => cfg.agentsInjection !== false,
    collectModels,
    isMirrorChildSession: (sid: string) => mirrorChildSessions.has(sid),
    isSubagentSession: (sid: string) => subagentSessions.has(sid),
    parentOfSubagent: (sid: string) => parentOfSubagent.get(sid) ?? null,
    markSubagentSession,
    isSessionDisabled,
    orchestratorPersona: (sid: string) => effectiveCfg(sid || "default").orchestratorPersona ?? "",
    subagentConcurrency: (sid: string) => effectiveCfg(sid || "default").subagentConcurrency,
    contextGuidance,
    orchestratorAgent: () => (process.env.NIGHTMARE_ORCHESTRATOR_AGENT || "orchestrator").trim().toLowerCase(),
    beginAutoRun: (sid: string) => beginAutoRun(cfg, sid),
    requestAutoRunFork,
    resolveForkFormReply,
    resolveForkFormCancel,
    takeAutoRunPrompt,
    rearmAutoRunPrompt,
  }
}

/** Host session creation time (ms), or null when the host does not report it. */
function sessionCreatedAt(info: unknown): number | null {
  if (!info || typeof info !== "object") return null
  const time = (info as { time?: unknown }).time
  if (!time || typeof time !== "object") return null
  const created = (time as { created?: unknown }).created
  if (typeof created === "number" && Number.isFinite(created) && created > 0) return created
  if (typeof created === "string") {
    const parsed = Date.parse(created)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function hostUsage(host: unknown, children: Set<string>, startedAt = Date.now()) {
  type Request = (args: unknown) => Promise<unknown>
  const session = (host as { session?: { get?: Request; context?: Request } } | null)?.session
  const get = session?.get?.bind(session)
  const context = session?.context?.bind(session)
  const baseReadSessionUsage = get ? async (sessionID: string) => {
    try { return await get({ sessionID }) } catch { /* Older host */ }
    try { return await get({ path: { id: sessionID } }) } catch { return callSessionGet(host, sessionID) }
  } : null

  // First attach to an EXISTING session: everything the host accumulated
  // before this plugin started (its own tokens plus delegated children) is
  // history, not spend caused by Nightmare. Seed the same persisted baseline
  // /budget-refresh uses, exactly once, from the first valid observation.
  // - A baseline that already exists (persisted or in-memory) is NEVER
  //   re-seeded: a reload must not reset a tracked session.
  // - Sessions created after plugin startup keep their full usage.
  // - Hosts without time.created (legacy) keep the old count-from-zero
  //   behavior; there is no reliable way to tell history from new spend.
  const seedHistoricalBaseline = async (sessionID: string, info: unknown): Promise<void> => {
    const id = sessionID || "default"
    if (getUsageBaseline(id)) return
    const persisted = loadSessionState().sessions[id]?.usageBaseline
    if (persisted) {
      // Reload after an in-memory LRU eviction: restore the stored baseline.
      setUsageBaseline(id, persisted.tokens, persisted.usd, persisted.subtreeTokens ?? 0, persisted.subtreeUsd ?? 0)
      return
    }
    const rec = info && typeof info === "object" ? info as Record<string, unknown> : null
    const tokens = rec?.tokens
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return
    const created = sessionCreatedAt(rec)
    if (created === null) return // legacy host: no reliable history marker
    if (created >= startedAt) {
      // Created after this plugin started: all spend is real. Persist an
      // explicit zero baseline so a later reload (where this session looks
      // historical) can never forgive it.
      setUsageBaseline(id, 0, 0, 0, 0)
      patchSessionState(id, { usageBaseline: { tokens: 0, usd: 0, subtreeTokens: 0, subtreeUsd: 0 } })
      return
    }
    try {
      const sessions = await listHostSessions(host)
      const child = subtreeUsage(id, sessions, { includeRoot: false })
      const ownTokens = totalTokenBuckets(normalizeTokenBuckets(tokens))
      const ownUsd = typeof rec?.cost === "number" && Number.isFinite(rec.cost) ? Math.max(0, rec.cost) : 0
      setUsageBaseline(id, ownTokens, ownUsd, child.tokens, child.usd)
      if (child.tokens > 0 || child.usd > 0) setSubtreeUsage(id, child.tokens, child.usd)
      patchSessionState(id, {
        usageBaseline: { tokens: ownTokens, usd: ownUsd, subtreeTokens: child.tokens, subtreeUsd: child.usd },
      })
    } catch {
      // Best effort: a failed read leaves no baseline, so the next valid
      // observation retries (host sync lanes are single-flight).
    }
  }
  const readSessionUsage = baseReadSessionUsage ? async (sessionID: string) => {
    const info = await baseReadSessionUsage(sessionID)
    await seedHistoricalBaseline(sessionID, info)
    return info
  } : null
  const sync = createUsageSync({
    readSessionUsage,
    readSessionMessages: context ? sessionID => context({ sessionID }) : null,
    listSessions: () => listHostSessions(host),
    isSubagentSession: sid => children.has(sid),
    recordHostUsage, getHostUsage, setSubtreeUsage, aggregateModelUsage,
  })
  return { ...sync, hostUsageCapable: !!get }
}
