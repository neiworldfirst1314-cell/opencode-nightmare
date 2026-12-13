// usage-sync.ts — per-instance usage sync coordinator (host snapshot, delegated
// subtree, per-model rows).
//
// Why this module exists: index.ts used to own three separate caches (host
// hydration, subtree hydration, model scan) with three ad-hoc throttle maps.
// That made races invisible: a forced read issued while a non-forced read was
// already in flight silently joined the OLD read (so /budget.reset captured a
// pre-reset baseline), and a read that landed after a rollback/invalidation
// wrote pre-rollback numbers back into the usage store.
//
// This module keeps the exact same observable semantics but injects the host
// access and the usage store, so it is deterministic and testable:
// - host snapshot : TTL 2s, single-flight, force during an in-flight read
//                   queues exactly ONE trailing read.
// - subtree       : 15s throttle, subagent roots skipped, partial host pages
//                   never treated as zero spend.
// - models        : TTL 4s, last-good fallback on read failure.
// - invalidation  : bumps a generation; any read that started before the bump
//                   is dropped instead of written (post-rollback safety).
//
// It deliberately does NOT own the sticky hard-limit marker or the budget
// baselines: invalidate() never clears them. Usage counters only move forward
// (see docs/USAGE.md); a rollback resets staleness, never measured spend.

import { subtreeUsage } from "./subtree-usage.js"
import type { SessionUsageLike } from "./subtree-usage.js"
import type { HostUsageSnapshot, ModelUsageLine } from "./usage.js"

export interface ModelsScan {
  ok: boolean
  at: number
  rows: ModelUsageLine[]
}

/** Typed dependency injection: host reads + usage store writes. */
export interface UsageSyncDeps {
  /** Monotonic clock (injectable for deterministic tests). */
  now?: () => number
  /** A delegated subagent has no descendants; subtree walks are pure overhead. */
  isSubagentSession?: (sessionID: string) => boolean
  /** Host session tree. May be a partial page — see syncSubtreeUsage. */
  listSessions: () => Promise<readonly SessionUsageLike[]>
  /** Host cumulative usage (session.get). null/undefined = capability absent. */
  readSessionUsage?: ((sessionID: string) => Promise<unknown>) | null
  /** Host message history (session.context) for per-model rows. */
  readSessionMessages?: ((sessionID: string) => Promise<unknown>) | null
  /** Usage store: replaces the snapshot (never adds). Missing tokens = no write. */
  recordHostUsage: (sessionID: string, cost: unknown, tokens: unknown) => unknown
  getHostUsage: (sessionID: string) => HostUsageSnapshot | null
  /** Usage store: replace the cached subtree totals. */
  setSubtreeUsage: (sessionID: string, tokens: number, usd: number) => unknown
  /** Pure per-model aggregation (usage.ts). */
  aggregateModelUsage: (messages: unknown) => ModelUsageLine[]
}

export interface UsageSync {
  /** Hydrate the host cumulative snapshot. Never throws. */
  syncHostUsage: (sessionID: string, force?: boolean) => Promise<boolean>
  /** Refresh the delegated subtree totals. Throws only if listSessions throws. */
  syncSubtreeUsage: (sessionID: string, force?: boolean) => Promise<void>
  /** Per-model usage rows with a short TTL; last-good on failure. */
  collectModels: (sessionID: string, force?: boolean) => Promise<ModelsScan | null>
  /** Drop freshness + block writes from reads that started before this call. */
  invalidate: (sessionID?: string) => void
  /** Raw host usage read (same shape as index.ts's sessionUsageInfo). */
  sessionUsageInfo: (sessionID: string) => Promise<unknown>
}

const HOST_USAGE_TTL_MS = 2000
const SUBTREE_TTL_MS = 15_000
const MODELS_TTL_MS = 4000
const MAX_TRACKED_SESSIONS = 50

function normalize(sessionID: string): string {
  return sessionID || "default"
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** One coalescing lane: at most one in-flight read plus one forced trailing read. */
interface Lane<T> {
  inflight: Promise<T> | null
  trailing: Promise<T> | null
}

interface HostLane extends Lane<boolean> {
  syncedAt: number
}

interface SubtreeLane extends Lane<void> {
  syncedAt: number
}

interface ModelsLane extends Lane<ModelsScan | null> {
  value: ModelsScan | null
}

/**
 * Queue the single trailing read for a forced refresh, but only if the lane is
 * still the live one when the in-flight read settles. invalidate() removes the
 * lane from its map, so a queued read from before the rollback resolves with
 * `cancelled()` instead of starting a fresh read and writing stale values.
 */
function queueTrailing<V>(
  lane: Lane<V>,
  isCurrent: () => boolean,
  start: () => Promise<V>,
  cancelled: () => V,
): Promise<V> {
  if (lane.trailing) return lane.trailing
  const inflight = lane.inflight
  if (!inflight) return start()
  const run = (): Promise<V> => (isCurrent() ? start() : Promise.resolve(cancelled()))
  const trailing = inflight.then(run, run)
  lane.trailing = trailing
  const clear = (): void => {
    if (lane.trailing === trailing) lane.trailing = null
  }
  void trailing.then(clear, clear)
  return trailing
}

/** Capped map that never evicts a key with an in-flight read. */
function cappedGet<V>(map: Map<string, V>, key: string, make: () => V, busy: (v: V) => boolean): V {
  const existing = map.get(key)
  if (existing !== undefined) {
    map.delete(key)
    map.set(key, existing)
    return existing
  }
  const created = make()
  map.set(key, created)
  while (map.size > MAX_TRACKED_SESSIONS) {
    let evicted = false
    for (const [k, v] of map) {
      if (k === key || busy(v)) continue
      map.delete(k)
      evicted = true
      break
    }
    if (!evicted) break
  }
  return created
}

export function createUsageSync(deps: UsageSyncDeps): UsageSync {
  const now = deps.now ?? Date.now
  const readSessionUsage = deps.readSessionUsage ?? null
  const readSessionMessages = deps.readSessionMessages ?? null
  const hostCapable = readSessionUsage !== null

  // ---------- generation guard ------------------------------------------
  // A read captures the generation it started under. invalidate() bumps it, so
  // any late arrival is discarded rather than overwriting post-rollback state.
  let globalEpoch = 0
  const sessionEpoch = new Map<string, number>()

  interface Epochs { global: number; session: number }
  const epochsFor = (id: string): Epochs => ({
    global: globalEpoch,
    session: sessionEpoch.get(id) ?? 0,
  })
  const epochsValid = (id: string, e: Epochs): boolean =>
    e.global === globalEpoch && e.session === (sessionEpoch.get(id) ?? 0)

  const hostLanes = new Map<string, HostLane>()
  const subtreeLanes = new Map<string, SubtreeLane>()
  const modelsLanes = new Map<string, ModelsLane>()

  const hostLane = (id: string): HostLane =>
    cappedGet(hostLanes, id, () => ({ syncedAt: 0, inflight: null, trailing: null }),
      (v) => v.inflight !== null || v.trailing !== null)
  const subtreeLane = (id: string): SubtreeLane =>
    cappedGet(subtreeLanes, id, () => ({ syncedAt: 0, inflight: null, trailing: null }),
      (v) => v.inflight !== null || v.trailing !== null)
  const modelsLane = (id: string): ModelsLane =>
    cappedGet(modelsLanes, id, () => ({ value: null, inflight: null, trailing: null }),
      (v) => v.inflight !== null || v.trailing !== null)

  // ---------- raw host read ---------------------------------------------
  const sessionUsageInfo = async (sessionID: string): Promise<unknown> => {
    if (!readSessionUsage) throw new Error("nightmare: host session.get unavailable.")
    return readSessionUsage(normalize(sessionID))
  }

  // ---------- host snapshot ---------------------------------------------
  const readAndRecordHost = async (id: string, epochs: Epochs): Promise<boolean> => {
    try {
      const info = await sessionUsageInfo(id)
      const rec = isRecord(info) ? info : null
      const tokens = rec && isRecord(rec.tokens) ? rec.tokens : null
      // No token object = host has no measurement; never record a fake 0.
      if (!tokens) return false
      // Rolled back / invalidated while this read was in flight: drop it.
      if (!epochsValid(id, epochs)) return false
      const cost = rec && typeof rec.cost === "number" ? rec.cost : 0
      deps.recordHostUsage(id, cost, tokens)
      hostLane(id).syncedAt = now()
      return true
    } catch {
      return false
    }
  }

  const startHostRefresh = (id: string): Promise<boolean> => {
    const lane = hostLane(id)
    const run = readAndRecordHost(id, epochsFor(id))
    lane.inflight = run
    const clear = (): void => {
      if (lane.inflight === run) lane.inflight = null
    }
    // `run` never rejects (readAndRecordHost catches); clear on both outcomes.
    void run.then(clear, clear)
    return run
  }

  const syncHostUsage = (sessionID: string, force = false): Promise<boolean> => {
    const id = normalize(sessionID)
    if (!hostCapable) return Promise.resolve(false)
    const lane = hostLane(id)
    if (!force && now() - lane.syncedAt < HOST_USAGE_TTL_MS && deps.getHostUsage(id)) {
      return Promise.resolve(true)
    }
    if (!lane.inflight) return startHostRefresh(id)
    if (!force) return lane.inflight
    // Forced read during an in-flight read: one trailing read, shared by every
    // force caller in that window (a second force must not queue a third).
    // A rollback cancels it: false, no stale write.
    return queueTrailing(
      lane,
      () => hostLanes.get(id) === lane,
      () => startHostRefresh(id),
      () => false,
    )
  }

  // ---------- delegated subtree -----------------------------------------
  const runSubtreeRefresh = async (id: string, epochs: Epochs): Promise<void> => {
    const lane = subtreeLane(id)
    // Throttle window starts now, like the original wiring. A failed walk still
    // consumes the window; a force call bypasses it.
    lane.syncedAt = now()
    const sessions = await deps.listSessions()
    // A limited host page may omit this root. That is not evidence of zero
    // spend: keep the last good totals rather than writing 0/0.
    if (!sessions.some((s) => s.id === id)) return
    if (!epochsValid(id, epochs)) return
    const totals = subtreeUsage(id, sessions, { includeRoot: false })
    deps.setSubtreeUsage(id, totals.tokens, totals.usd)
  }

  const startSubtreeRefresh = (id: string): Promise<void> => {
    const lane = subtreeLane(id)
    const run = runSubtreeRefresh(id, epochsFor(id))
    // Swallow rejection for the lane bookkeeping only; the caller still gets
    // the rejected promise so failures are not silently claimed as success.
    lane.inflight = run
    const clear = (): void => {
      if (lane.inflight === run) lane.inflight = null
    }
    void run.then(clear, clear)
    return run
  }

  const syncSubtreeUsage = (sessionID: string, force = false): Promise<void> => {
    const id = normalize(sessionID)
    if (deps.isSubagentSession?.(id)) return Promise.resolve()
    const lane = subtreeLane(id)
    if (!force) {
      if (lane.inflight) return lane.inflight
      if (now() - lane.syncedAt < SUBTREE_TTL_MS) return Promise.resolve()
      return startSubtreeRefresh(id)
    }
    if (!lane.inflight) return startSubtreeRefresh(id)
    // A rollback cancels the queued walk: no stale subtree write.
    return queueTrailing(
      lane,
      () => subtreeLanes.get(id) === lane,
      () => startSubtreeRefresh(id),
      () => undefined,
    )
  }

  // ---------- per-model rows --------------------------------------------
  const runModelsScan = async (id: string, epochs: Epochs): Promise<ModelsScan | null> => {
    const lane = modelsLane(id)
    if (!readSessionMessages) return lane.value
    try {
      const messages = await readSessionMessages(id)
      // Never cache rows derived from pre-rollback history.
      if (!epochsValid(id, epochs)) return lane.value
      const rec: ModelsScan = {
        ok: true,
        at: now(),
        rows: deps.aggregateModelUsage(messages),
      }
      lane.value = rec
      return rec
    } catch {
      return lane.value
    }
  }

  const startModelsScan = (id: string): Promise<ModelsScan | null> => {
    const lane = modelsLane(id)
    const run = runModelsScan(id, epochsFor(id))
    lane.inflight = run
    const clear = (): void => {
      if (lane.inflight === run) lane.inflight = null
    }
    void run.then(clear, clear)
    return run
  }

  const collectModels = (sessionID: string, force = false): Promise<ModelsScan | null> => {
    const id = normalize(sessionID)
    const lane = modelsLane(id)
    if (!force && lane.value && now() - lane.value.at < MODELS_TTL_MS) {
      return Promise.resolve(lane.value)
    }
    if (!lane.inflight) return startModelsScan(id)
    if (!force) return lane.inflight
    // A rollback cancels the queued scan: return the last good value, never
    // cache rows derived from the pre-rollback history.
    return queueTrailing(
      lane,
      () => modelsLanes.get(id) === lane,
      () => startModelsScan(id),
      () => lane.value,
    )
  }

  // ---------- invalidation ----------------------------------------------
  // Called after a fork rollback / config restore / explicit refresh. It drops
  // cached freshness and generations, never usage figures, baselines or the
  // sticky hard-limit marker.
  const invalidate = (sessionID?: string): void => {
    if (sessionID === undefined) {
      globalEpoch += 1
      hostLanes.clear()
      subtreeLanes.clear()
      modelsLanes.clear()
      sessionEpoch.clear()
      return
    }
    const id = normalize(sessionID)
    sessionEpoch.set(id, (sessionEpoch.get(id) ?? 0) + 1)
    hostLanes.delete(id)
    subtreeLanes.delete(id)
    modelsLanes.delete(id)
  }

  return { syncSubtreeUsage, syncHostUsage, collectModels, invalidate, sessionUsageInfo }
}
