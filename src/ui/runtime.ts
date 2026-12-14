import type { Plugin } from "@opencode/plugin/tui"
import type { CumulativeUsageSnapshot, SettingsSnapshot, StatusSnapshot } from "../settings-rpc.js"
import type {
  SettingsScope,
  ForkView,
  ForkCacheEntry,
  SessionCache,
  SettingsCache,
  QuotaStateView,
  QuotaCache,
  TuiCache,
  RpcApi,
} from "./types.js"
import { rpcOf } from "./rpc.js"
import {
  rpcFailure,
  parseSettingsReply,
  parseCumulative,
  parseStatusReply,
  parseForkReply,
  parseQuotaState,
  parseLiveQuota,
} from "./decode.js"
import { isRecord, errorText } from "./format.js"

const STATUS_REFRESH_MIN_MS = 1200
const SETTINGS_FRESH_MS = 3000
/** The quota cache is refreshed by the quota plugin itself; poll it rarely. */
const QUOTA_REFRESH_MIN_MS = 30000
const MAX_SESSION_CACHE = 32

export function emptyCache(): TuiCache {
  return {
    sessions: {},
    settings: {},
    quota: { phase: "idle", state: null, error: "", at: 0 },
    forks: {},
  }
}

// ---------------------------------------------------------------- runtime (cache + loaders + actions)

/**
 * Host usage read for the sidebar. `data.session.get` is the TUI's live
 * SessionInfo store (cost + cumulative token buckets, updated by
 * session.usage.updated); `client.session.get` is the direct host fallback.
 * Returns null when the host has not reported — callers must render "—",
 * never a measured 0.
 */
function hostUsageFromStore(context: Plugin.Context, sessionID: string): CumulativeUsageSnapshot | null {
  try {
    const info = context.data.session.get(sessionID) as unknown
    if (!isRecord(info)) return null
    return parseCumulative({ cost: info.cost, tokens: info.tokens, total: undefined })
  } catch {
    return null
  }
}

async function readHostUsage(context: Plugin.Context, sessionID: string): Promise<CumulativeUsageSnapshot | null> {
  const cached = hostUsageFromStore(context, sessionID)
  if (cached) return cached
  try {
    await context.data.session.sync(sessionID)
  } catch {
    /* sync is best-effort; the direct client read below is the fallback */
  }
  const synced = hostUsageFromStore(context, sessionID)
  if (synced) return synced
  try {
    const info = (await context.client.session.get({ sessionID })) as unknown
    if (!isRecord(info)) return null
    return parseCumulative({ cost: info.cost, tokens: info.tokens, total: undefined })
  } catch {
    return null
  }
}

function freshestHost(
  a: CumulativeUsageSnapshot | null,
  b: CumulativeUsageSnapshot | null,
): CumulativeUsageSnapshot | null {
  if (!a) return b
  if (!b) return a
  // Session totals are cumulative/monotonic for the lifetime of a session:
  // keep the larger snapshot so a slightly stale source cannot roll the row
  // backwards. Ties keep `a` (our own host read).
  if (b.total > a.total) return b
  if (b.total === a.total && b.cost > a.cost) return b
  return a
}

/**
 * A `status.get` that started before a server-confirmed `session.set` can
 * still answer with the pre-switch `disabled` value. Keep the confirmed value
 * for such stale replies; reads started after the confirmation accept the
 * server's value as-is (so another client's change still shows up).
 */
function confirmedSwitchAt(
  confirmed: Map<string, { disabled: boolean; at: number }>,
  sessionID: string,
  startedAt: number,
  snapshot: StatusSnapshot,
): StatusSnapshot {
  const last = confirmed.get(sessionID)
  if (!last || last.at <= startedAt || last.disabled === snapshot.disabled) return snapshot
  return { ...snapshot, disabled: last.disabled }
}

export interface Runtime {
  context: Plugin.Context
  cache: TuiCache
  status: (sessionID: string, force: boolean) => Promise<StatusSnapshot | null>
  settings: (force: boolean, sessionID?: string, scope?: SettingsScope) => Promise<SettingsSnapshot | null>
  settingsSnapshot: (sessionID: string) => SettingsSnapshot | null
  settingsError: (sessionID?: string) => string
  statusError: (sessionID: string) => string
  /** Fork snapshot + session tree (read-only). Missing RPC degrades to null. */
  forkView: (sessionID: string, force: boolean) => Promise<ForkView | null>
  forkViewOf: (sessionID: string) => ForkCacheEntry | null
  forkViewError: (sessionID: string) => string
  storeSettings: (snapshot: SettingsSnapshot, sessionID?: string) => void
  /** Patch only the server-confirmed per-session switch (no fake full re-read). */
  storeSessionDisabled: (sessionID: string, disabled: boolean) => void
  rpc: () => RpcApi | null
  /** Quota cache read (global, not per-session). */
  quota: (force?: boolean) => Promise<QuotaStateView | null>
  quotaState: () => QuotaStateView | null
  quotaError: () => string
  selection: () => boolean
  currentSessionID: () => string | undefined
  dispose: () => void
}

export function createRuntime(
  context: Plugin.Context,
  cache: TuiCache,
  setCache: (mutation: (draft: TuiCache) => void) => void,
): Runtime {
  const statusInflight = new Map<string, Promise<StatusSnapshot | null>>()
  const settingsInflight = new Map<string, Promise<SettingsSnapshot | null>>()
  // Last server-confirmed per-session plugin switch. A `status.get` that was
  // already in flight when `session.set` confirmed can still answer with the
  // pre-switch value; the confirmed value wins for such stale replies so the
  // sidebar cannot bounce back to "on" (or "off") on its own.
  const confirmedSwitches = new Map<string, { disabled: boolean; at: number }>()
  let disposed = false

  const writeSession = (sessionID: string, value: SessionCache): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        if (!draft.sessions[sessionID] && Object.keys(draft.sessions).length >= MAX_SESSION_CACHE) {
          let oldestID = ""
          let oldestAt = Number.POSITIVE_INFINITY
          for (const [id, entry] of Object.entries(draft.sessions)) {
            if (entry.at < oldestAt) {
              oldestAt = entry.at
              oldestID = id
            }
          }
          if (oldestID) delete draft.sessions[oldestID]
        }
        draft.sessions[sessionID] = value
      })
    } catch {
      /* store disposed / hot reload — keep the UI honest, drop the update */
    }
  }

  const writeSettings = (value: SettingsCache): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        const settings = draft.settings
        if (!settings[value.sid] && Object.keys(settings).length >= MAX_SESSION_CACHE) {
          const oldest = Object.keys(settings).sort((a, b) => settings[a].at - settings[b].at)[0]
          delete settings[oldest]
        }
        settings[value.sid] = value
      })
    } catch {
      /* store disposed */
    }
  }

  const loadStatus = (sessionID: string, force: boolean): Promise<StatusSnapshot | null> => {
    const sid = String(sessionID ?? "")
    if (!sid) return Promise.resolve(null)
    const existing = statusInflight.get(sid)
    if (existing) return existing
    const current = cache.sessions[sid]
    if (!force && current && current.at > 0 && Date.now() - current.at < STATUS_REFRESH_MIN_MS) {
      return Promise.resolve(current.phase === "ready" ? current.snapshot : null)
    }
    if (!current?.snapshot) {
      writeSession(sid, {
        phase: "loading",
        snapshot: null,
        error: "",
        host: current?.host ?? null,
        at: current?.at ?? 0,
        fetchedAt: current?.fetchedAt ?? 0,
      })
    }
    const run = (async (): Promise<StatusSnapshot | null> => {
      // Anything confirmed after this read started is newer than its answer.
      const startedAt = Date.now()
      // Host usage first: the sidebar must show host tokens for existing
      // history even when the settings/budget RPC is down. Unknown stays null.
      const host = await readHostUsage(context, sid)
      const rpc = rpcOf(context)
      if (!rpc) {
        writeSession(sid, {
          phase: "error",
          snapshot: cache.sessions[sid]?.snapshot ?? null,
          error: "server RPC unavailable (client.rpc missing)",
          host,
          at: Date.now(),
          fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
        })
        return null
      }
      try {
        const reply = parseStatusReply(await rpc.statusGet(sid))
        if (!reply.ok) {
          writeSession(sid, {
            phase: "error",
            snapshot: cache.sessions[sid]?.snapshot ?? null,
            error: reply.error,
            host,
            at: Date.now(),
            fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
          })
          return null
        }
        if (reply.snapshot.sessionID !== sid) {
          writeSession(sid, {
            phase: "error",
            snapshot: cache.sessions[sid]?.snapshot ?? null,
            error: "server returned a snapshot for a different session",
            host,
            at: Date.now(),
            fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
          })
          return null
        }
        const snapshot = confirmedSwitchAt(confirmedSwitches, sid, startedAt, reply.snapshot)
        writeSession(sid, {
          phase: "ready",
          snapshot,
          error: "",
          // Prefer whichever source is further along (both are cumulative);
          // our own host read covers the RPC-unavailable case.
          host: freshestHost(host, reply.snapshot.cumulative),
          at: Date.now(),
          fetchedAt: Date.now(),
        })
        return snapshot
      } catch (err) {
        writeSession(sid, {
          phase: "error",
          snapshot: cache.sessions[sid]?.snapshot ?? null,
          error: errorText(err),
          host,
          at: Date.now(),
          fetchedAt: cache.sessions[sid]?.fetchedAt ?? 0,
        })
        return null
      }
    })()
    statusInflight.set(sid, run)
    void run.finally(() => {
      if (statusInflight.get(sid) === run) statusInflight.delete(sid)
    })
    return run
  }

  // ---- fork view (read-only; one cache entry per session) -----------------
  const forkInflight = new Map<string, Promise<ForkView | null>>()
  const forkOf = (sessionID: string): ForkCacheEntry | null => {
    const forks = cache.forks ?? {}
    return forks[String(sessionID ?? "")] ?? null
  }
  const writeFork = (sessionID: string, entry: ForkCacheEntry): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        if (!draft.forks) draft.forks = {}
        draft.forks[String(sessionID ?? "")] = entry
      })
    } catch {
      /* store disposed / hot reload */
    }
  }
  const loadFork = (sessionID: string, force: boolean): Promise<ForkView | null> => {
    const sid = String(sessionID ?? "")
    if (!sid) return Promise.resolve(null)
    const existing = forkInflight.get(sid)
    if (existing) return existing
    const current = forkOf(sid)
    if (!force && current && current.at > 0 && Date.now() - current.at < STATUS_REFRESH_MIN_MS) {
      return Promise.resolve(current.view)
    }
    const rpc = rpcOf(context)
    if (!rpc || !rpc.forkView) {
      const error = rpc ? "fork RPC unavailable on this server" : "server RPC unavailable (client.rpc missing)"
      writeFork(sid, { phase: "error", view: current?.view ?? null, error, at: Date.now() })
      return Promise.resolve(current?.view ?? null)
    }
    const forkCall = rpc.forkView
    const run = (async (): Promise<ForkView | null> => {
      try {
        const reply = parseForkReply(await forkCall(sid))
        if (!reply.ok) {
          writeFork(sid, { phase: "error", view: current?.view ?? null, error: reply.error, at: Date.now() })
          return current?.view ?? null
        }
        if (reply.view.sessionID !== sid) {
          writeFork(sid, {
            phase: "error",
            view: current?.view ?? null,
            error: "server returned a fork view for a different session",
            at: Date.now(),
          })
          return current?.view ?? null
        }
        writeFork(sid, { phase: "ready", view: reply.view, error: "", at: Date.now() })
        return reply.view
      } catch (err) {
        writeFork(sid, { phase: "error", view: current?.view ?? null, error: errorText(err), at: Date.now() })
        return current?.view ?? null
      }
    })()
    forkInflight.set(sid, run)
    void run.finally(() => {
      if (forkInflight.get(sid) === run) forkInflight.delete(sid)
    })
    return run
  }

  /** Session id from the router (undefined when no session route is active). */
  const currentSessionID = (): string | undefined => {
    try {
      const route = context.ui.router.current()
      if (route.type === "session") return route.sessionID
    } catch {
      /* router unavailable */
    }
    return undefined
  }

  const loadSettings = (
    force: boolean,
    sessionID?: string,
    scope: SettingsScope = "session",
  ): Promise<SettingsSnapshot | null> => {
    // "default" is a server-side placeholder, not a host session id: sending it
    // makes the host reject the RPC. With no session open there is nothing to
    // read, so report "no snapshot" instead of a raw schema error.
    const sid = scope === "global" ? "" : String(sessionID ?? currentSessionID() ?? "")
    if (scope === "session" && !sid) return Promise.resolve(null)
    const key = `${scope}:${sid}`
    const inflight = settingsInflight.get(key)
    if (inflight) return inflight
    const current = cache.settings[sid]
    if (
      !force &&
      current?.phase === "ready" &&
      current.sid === sid &&
      current.scope === scope &&
      current.at > 0 &&
      Date.now() - current.at < SETTINGS_FRESH_MS
    ) {
      return Promise.resolve(current.snapshot)
    }
    // Global scope never overwrites the sidebar cache: the sidebar shows the
    // current session's effective settings, not the persisted defaults.
    if (scope === "session" && !current?.snapshot) {
      writeSettings({ phase: "loading", snapshot: null, error: "", at: current?.at ?? 0, sid, scope })
    }
    const run = (async (): Promise<SettingsSnapshot | null> => {
      const fail = (error: string): null => {
        if (scope === "session") {
          writeSettings({
            phase: "error",
            snapshot: cache.settings[sid]?.snapshot ?? null,
            error,
            at: Date.now(),
            sid,
            scope,
          })
        }
        return null
      }
      const rpc = rpcOf(context)
      if (!rpc || !rpc.settingsGet) {
        return fail(rpc ? "settings RPC unavailable on this server" : "server RPC unavailable (client.rpc missing)")
      }
      try {
        const input = scope === "global"
          ? { scope: "global" }
          : { scope: "session", sessionID: sid || undefined }
        const reply = parseSettingsReply(await rpc.settingsGet(input))
        if (!reply.ok) return fail(reply.error)
        if (scope === "session") {
          writeSettings({ phase: "ready", snapshot: reply.snapshot, error: "", at: Date.now(), sid, scope })
        }
        return reply.snapshot
      } catch (err) {
        return fail(errorText(err))
      }
    })()
    settingsInflight.set(key, run)
    void run.finally(() => {
      if (settingsInflight.get(key) === run) settingsInflight.delete(key)
    })
    return run
  }

  let quotaInflight: Promise<QuotaStateView | null> | null = null

  const writeQuota = (value: QuotaCache): void => {
    if (disposed) return
    try {
      setCache((draft) => {
        draft.quota = value
      })
    } catch {
      /* store disposed */
    }
  }

  /**
   * Read the provider quota cache through the server RPC (`json:true`).
   * Quota is global (not per-session), so this is fetched on mount and on an
   * explicit refresh only — no timers, no polling.
   */
  const loadQuota = (force = false): Promise<QuotaStateView | null> => {
    if (quotaInflight) return quotaInflight
    // storage.memory survives plugin hot reloads: an older generation's cache
    // has no `quota` field, so never read it unguarded.
    const current: QuotaCache = cache.quota ?? { phase: "idle", state: null, error: "", at: 0 }
    if (!force && current.at > 0 && Date.now() - current.at < QUOTA_REFRESH_MIN_MS) {
      return Promise.resolve(current.state)
    }
    const rpc = rpcOf(context)
    if (!rpc || !rpc.quotaGet) {
      writeQuota({
        phase: "error",
        state: current.state,
        error: "quota RPC unavailable on this server",
        at: Date.now(),
      })
      return Promise.resolve(null)
    }
    const quotaGet = rpc.quotaGet
    const run = (async (): Promise<QuotaStateView | null> => {
      try {
        const raw = await quotaGet({ json: true })
        if (isRecord(raw) && raw.ok === false) {
          writeQuota({
            phase: "error",
            state: cache.quota.state,
            error: rpcFailure(raw),
            at: Date.now(),
          })
          return null
        }
        const state = isRecord(raw) ? parseQuotaState(raw.state) : null
        if (!state) {
          writeQuota({
            phase: "error",
            state: cache.quota.state,
            error: "quota.get returned an unreadable state",
            at: Date.now(),
          })
          return null
        }
        if (isRecord(raw)) state.live = parseLiveQuota(raw.live)
        writeQuota({ phase: "ready", state, error: "", at: Date.now() })
        return state
      } catch (err) {
        writeQuota({
          phase: "error",
          state: cache.quota.state,
          error: errorText(err),
          at: Date.now(),
        })
        return null
      }
    })()
    quotaInflight = run
    void run.finally(() => {
      if (quotaInflight === run) quotaInflight = null
    })
    return run
  }

  return {
    context,
    cache,
    status: loadStatus,
    settings: loadSettings,
    quota: loadQuota,
    quotaState: () => {
      const q = cache.quota
      return q && q.phase === "ready" ? q.state : null
    },
    quotaError: () => cache.quota?.error ?? "",
    settingsSnapshot: (sessionID: string) => {
      const s = cache.settings[sessionID]
      return s?.phase === "ready" && s.scope === "session" ? s.snapshot : null
    },
    settingsError: (sid = currentSessionID()) => cache.settings[sid ?? "default"]?.error ?? "",
    statusError: (sessionID: string) => cache.sessions[String(sessionID ?? "")]?.error ?? "",
    forkView: (sessionID: string, force: boolean) => loadFork(sessionID, force),
    forkViewOf: (sessionID: string) => forkOf(sessionID),
    forkViewError: (sessionID: string) => forkOf(sessionID)?.error ?? "",
    storeSettings: (snapshot: SettingsSnapshot, sessionID?: string) => {
      const sid = String(sessionID ?? currentSessionID() ?? "default")
      writeSettings({ phase: "ready", snapshot, error: "", at: Date.now(), sid, scope: "session" })
    },
    storeSessionDisabled: (sessionID: string, disabled: boolean) => {
      const sid = String(sessionID ?? "")
      if (!sid) return
      // Record the confirmed switch first: an older in-flight status.get must
      // not overwrite it with the pre-switch value.
      confirmedSwitches.set(sid, { disabled, at: Date.now() })
      const current = cache.sessions[sid]
      if (!current?.snapshot) return
      // Only the switch was confirmed by the server; keep at/fetchedAt so the
      // row still shows when the rest of the snapshot was actually read.
      writeSession(sid, { ...current, snapshot: { ...current.snapshot, disabled } })
    },
    rpc: () => rpcOf(context),
    selection: () => {
      try {
        const selection = context.renderer.getSelection()
        if (!selection) return false
        const text = selection.getSelectedText()
        return typeof text === "string" && text.length > 0
      } catch {
        return false
      }
    },
    currentSessionID,
    dispose: () => {
      disposed = true
      statusInflight.clear()
      forkInflight.clear()
      settingsInflight.clear()
      confirmedSwitches.clear()
    },
  }
}
