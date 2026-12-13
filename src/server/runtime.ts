import { recordHostUsage, getHostUsage, setSubtreeUsage, aggregateModelUsage } from "../usage.js"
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
  const usage = hostUsage(host, subagentSessions)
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

function hostUsage(host: unknown, children: Set<string>) {
  type Request = (args: unknown) => Promise<unknown>
  const session = (host as { session?: { get?: Request; context?: Request } } | null)?.session
  const get = session?.get?.bind(session)
  const context = session?.context?.bind(session)
  const readSessionUsage = get ? async (sessionID: string) => {
    try { return await get({ sessionID }) } catch { /* Older host */ }
    try { return await get({ path: { id: sessionID } }) } catch { return callSessionGet(host, sessionID) }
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
