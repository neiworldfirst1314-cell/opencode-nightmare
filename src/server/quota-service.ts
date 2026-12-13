import { createLiveQuota } from "../quota-live.js"
import type { LiveQuotaReader } from "../quota-live.js"
import { createQuotaTool, liveQuotaReport } from "../quota.js"
import { sessionStatePath } from "../session-state.js"
import type { NightmareConfig } from "./config.js"
import { readOpencodeProviderTargets } from "./host.js"
import * as path from "node:path"

export function createQuotaService(cfg: NightmareConfig) {
  // ---- live quota (provider /usage) --------------------------------------
  // Lazy: nothing is fetched until a reader (RPC/sidebar) asks. TTL 60s; the
  // cache lives next to the session state so a restart keeps the last snapshot.
  const liveQuota: LiveQuotaReader = createLiveQuota({
    cacheFile: path.join(path.dirname(sessionStatePath()), "quota-live.json"),
  })
  const quotaTargetsLoaded = { at: 0 }
  const refreshQuotaTargets = (force = false): void => {
    if (Date.now() - quotaTargetsLoaded.at < 60_000 && !force) return
    quotaTargetsLoaded.at = Date.now()
    if (cfg.quotaLive === false) {
      liveQuota.setTargets([])
      return
    }
    void readOpencodeProviderTargets()
      .then((targets) => liveQuota.setTargets(targets))
      .catch(() => { /* no readable opencode.json → nothing to probe */ })
  }
  refreshQuotaTargets(true)
  const quotaToolBase = createQuotaTool()
  // Every quota read carries the live provider probe too: "no cache" must not
  // mean "no balance". The cache stays the fallback; the probe is additive.
  const quotaTool = {
    ...quotaToolBase,
    execute: async (args: Record<string, unknown>) => {
      const report = await quotaToolBase.execute(args)
      let live = liveQuota.snapshot()
      if (live.providers.length === 0) live = await liveQuota.refresh()
      return `${report}\n\n${liveQuotaReport(live.providers, live.fetchedAt)}`
    },
  }
  return { quotaTool, liveQuota, refreshQuotaTargets }
}
export type QuotaService = ReturnType<typeof createQuotaService>
