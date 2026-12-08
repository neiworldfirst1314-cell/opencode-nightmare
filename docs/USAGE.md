# USAGE — usage / compact counting data layer (`src/usage.ts`)

Pure in-memory counters. No timers, no IO, no host calls. Zero runtime deps.

## State & memory bounds

- Per-session isolation: `usageBySession: Map<sessionID, { tokens, usd }>` and
  `compactBySession: Map<sessionID, number>`.
- Cap: each Map holds **≤ 50 sessions**. On insert beyond 50, the oldest key is
  evicted. Reads refresh recency (delete + re-set = LRU); read-only getters
  (`getUsageStats`, `getCompactCount`, `getBudgetState`, `getSidebarSnapshot`)
  refresh LRU only when the key exists and **never create entries**, so sidebar
  polling cannot pollute the Maps with unknown session IDs.
- **Process restart zeroes all counts.** There is no persistence. Document this
  to users wherever budget numbers are displayed.

## Host field alignment & trust boundary

Mirrors `index.ts` `tool.execute.after` accumulation (~344-349):

| Source field | Meaning | Trust |
|---|---|---|
| `p.tokens` (number) | exact host token count | trusted as-is |
| `p.cost` → `p.usd` (number, first numeric wins) | exact host cost | trusted as-is |
| `p.output` / `p.result` (string) | transcript text for fallback | **estimate only**: `ceil(len/4)` |

`extractUsageFromEvent(props)` implements this: numeric `tokens`/`cost`/`usd`
are used directly (non-numeric, negative, `NaN` → 0); only when `tokens` is not
a number does it fall back to `estimateTokens(p.output ?? p.result)` and sets
`estimated=true`. Callers that display numbers should label estimated values as
approximate. `recordUsage(sessionID, tokens, usd)` only accumulates — it never
decrements; negatives are clamped to 0.

## Compact counting (success-only)

- `incCompact(sessionID): number` — call **only after** the host compact promise
  resolves. Never call on the `action=ask` / missing-API fallback prompt path
  and never in a `catch` block. Failed compacts must not count.
- Compact failure handling is log-only: the `catch` branch does
  `console.warn((e as Error).message)` and never escalates to a human-confirm
  interaction (the host exposes no confirm UI; the fallback prompt text that
  contains "please confirm" is advisory copy only, not a blocking gate).
- `getCompactCount(sessionID): number` — read-only.

## confirm-semantics fix

The host exposes **no confirm interaction**. Therefore a configured
`onExceeded: "confirm"` must not pose as a blocking confirm gate:

- `getBudgetState()` normalizes `"confirm"` → `verdict: "warn"` with
  `needsHumanReview: true` and copy that says explicitly: no host confirm
  interaction exists, treated as warn, needs human review, **not blocking**.
- Only `verdict: "stop"` blocks (the caller throws). `"warn"` only logs via
  `console.warn`. Never write copy that claims a warn/confirm path "blocked"
  execution.

## Sidebar interface (poll, don't push)

Minimal read-only surface — poll one small snapshot, never full history:

- `getUsageStats(sessionID): UsageStats` → `{ tokens, usd, compacts }`
- `getCompactCount(sessionID): number`
- `getBudgetState(budget, sessionID): BudgetState` → `{ verdict, used, limit, unit, text, needsHumanReview }`
- `getSidebarSnapshot(sessionID, budget?): SidebarUsageSnapshot` — one object
  per poll: usage + compact count + optional `{ used, limit, unit, verdict }`.

Sidebar polls (e.g. every few seconds); the data layer never pushes.

## Wiring snippet (for Orchestrator to merge into `src/index.ts`)

Do not duplicate counter logic in `index.ts` — import from `./usage.js`:

```ts
import {
  extractUsageFromEvent,
  recordUsage,
  incCompact,
  getBudgetState,
  maybeCompactText, // if kept local: see note below
} from "./usage.js"

// Gate 1 (tool.execute.before): replace checkBudget with getBudgetState.
const sessionID = strArg(p.sessionID, "default");
const state = getBudgetState(cfg.budget, sessionID);
if (state.verdict === "stop") {
  throw new Error(state.text);
}
if (state.verdict === "warn") {
  // confirm arrives here as warn with needsHumanReview=true — log, never throw.
  console.warn(state.text);
}

// Gate 2 (tool.execute.after): replace manual numArg/estimateTokens with:
const found = extractUsageFromEvent(p as Record<string, unknown>);
recordUsage(sessionID, found.tokens, found.usd);

// Context force path: count only on success.
if (v === "force") {
  try {
    const note = await maybeCompact(host, cfg, sessionID);
    // maybeCompact must report whether host compact actually ran;
    // only then: incCompact(sessionID);
    console.warn(note);
  } catch (e) { console.warn((e as Error).message); /* no incCompact on failure */ }
}
```

Note: `maybeCompact` currently returns only a string, so the caller cannot tell
success from fallback-prompt. Recommended minimal change for the owning lane:
have it return `{ text, compacted: boolean }` (or a boolean out-param), and call
`incCompact(sessionID)` only when `compacted === true`. Until then, do not call
`incCompact` from the fallback-prompt branch. `index.ts` stay untouched by this lane; new code should import helpers from
`usage.ts` going forward to avoid drift.

## Interface signatures (quick ref)

```ts
recordUsage(sessionID: string, tokens?: number, usd?: number): UsageTotals
extractUsageFromEvent(props: Record<string, unknown>): { tokens: number; usd: number; estimated: boolean }
estimateTokens(text: unknown): number
incCompact(sessionID: string): number
getCompactCount(sessionID: string): number
getUsageStats(sessionID: string): UsageStats // { tokens, usd, compacts }
getBudgetState(budget: BudgetInput, sessionID: string): BudgetState
getSidebarSnapshot(sessionID: string, budget?: BudgetInput): SidebarUsageSnapshot
trackedSessionCount(): number
```
