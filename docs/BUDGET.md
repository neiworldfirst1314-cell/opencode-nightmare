# BUDGET — dual-track budget (`src/budget.ts`)

Soft reference + hard kill. Pure in-memory, zero runtime deps, no timers, no IO.

## 1. Dual semantics

| Track | Config | At limit | Who decides | Blocks tools? |
|---|---|---|---|---|
| **soft** (reference) | `budget.soft{ limit, unit }` | `checkSoft` → `exceeded=true`, caller only `console.warn` | the model (continue or converge scope) | **never** |
| **hard** (kill) | `budget.hard{ limit, unit }` | `checkHard` → `exceeded=true` + sticky kill marker, caller **throws** | nobody — task ends | **yes, everything incl. commit** |

- Counters are **not** duplicated: `budget.ts` reads live numbers from
  `usage.ts` (`getUsageStats`; accumulation stays `recordUsage` /
  `extractUsageFromEvent` in the `tool.execute.after` gate). This module only
  adds verdict text + the killed-session set.
- `hard >= soft` is enforced by `clampDualBudget`, but **only when both
  tracks share the same unit**. Mixed units (soft in `tokens`, hard in `usd`)
  are incomparable and are left as sanitized — each track is then evaluated
  against its own counter.
- Soft copy never claims to block. Hard copy always states that all further
  tool execution (including commit) is refused.
- This lane does **not** touch the legacy single `budget{ unit, limit,
  onExceeded }` path in `index.ts` / `usage.ts`; both can coexist until the
  Orchestrator migrates config. Do not mix them for one session (double warn).
  Legacy `onExceeded: "confirm"` is soft-only (equivalent to `warn`, never blocks — the host
  has no confirm interaction); only `"stop"` blocks.

## 2. Config example

```json
{
  "budget": {
    "soft": { "limit": 100000, "unit": "tokens" },
    "hard": { "limit": 200000, "unit": "tokens" }
  }
}
```

Mixed-unit example (no cross-track clamping; each track uses its own unit):

```json
{
  "budget": {
    "soft": { "limit": 80000, "unit": "tokens" },
    "hard": { "limit": 5, "unit": "usd" }
  }
}
```

`loadConfig` addition (Orchestrator merges; `hard>=soft` clamp, same-unit only):

```ts
import { clampDualBudget } from "./budget.js"
// ...after existing budget env/default resolution, before `return cfg`:
const dual = clampDualBudget(
  (cfg as unknown as { budget?: { soft?: unknown } }).budget?.soft,
  (cfg as unknown as { budget?: { soft?: unknown; hard?: unknown } }).budget?.hard,
);
(cfg as unknown as { budget: unknown }).budget = dual;
```

(`NightmareConfig.budget` type migration itself belongs to the Orchestrator;
this lane only provides the clamp + gate helpers and must not edit
`src/index.ts`.)

## 3. Wiring snippet (for Orchestrator to merge into `src/index.ts`)

Gate 1 — `tool.execute.before` (killed-first, then hard-throw, then soft-warn):

```ts
import { checkSoft, checkHard, assertNotKilled } from "./budget.js";

// ...inside `if (event.type === "tool.execute.before") {`, FIRST line:
const sessionID = strArg(p.sessionID, "default");
assertNotKilled(sessionID); // previously hard-killed → throws, refuses everything incl. commit
const hard = checkHard(cfg.budget.hard, sessionID);
if (hard.exceeded) {
  throw new Error(hard.text); // ends the task; marker is already sticky
}
const soft = checkSoft(cfg.budget.soft, sessionID);
if (soft.exceeded) {
  console.warn(soft.text); // reference only — never throw
}
// ...then existing disabledTools / context gates...
```

Gate 2 — `tool.execute.after` (unchanged accumulation, then arm the kill
marker so the *next* before-gate refuses without one extra over-limit tool):

```ts
import { extractUsageFromEvent, recordUsage } from "./usage.js";
import { checkHard } from "./budget.js";

// ...inside `if (event.type === "tool.execute.after") {`:
const sessionID = strArg(p.sessionID, "default");
const found = extractUsageFromEvent(p as Record<string, unknown>);
recordUsage(sessionID, found.tokens, found.usd);
const hard = checkHard(cfg.budget.hard, sessionID);
if (hard.exceeded) {
  // Task is already over budget; this only arms the sticky marker + logs.
  // The next before-gate (assertNotKilled) refuses everything incl. commit.
  console.warn(hard.text);
}
```

Commit note: `nightmare_commit` needs **no** extra check — it is a tool, so
the before-gate above already refuses it after a hard kill. Do not add a
second commit-local budget check (would drift).

## 4. Interface signatures (quick ref)

```ts
interface BudgetTrack { limit: number; unit: "tokens" | "usd" }
interface DualBudgetConfig { soft: BudgetTrack; hard: BudgetTrack }
interface SoftState { exceeded: boolean; used: number; limit: number; unit: BudgetUnit; text: string }
interface HardState extends SoftState { killed: boolean }
interface DualBudgetState { soft: SoftState; hard: HardState; killed: boolean }

clampDualBudget(soft: unknown, hard: unknown): DualBudgetConfig
checkSoft(soft: BudgetTrack, sessionID: string): SoftState
checkHard(hard: BudgetTrack, sessionID: string): HardState // sets kill marker on exceed
getBudgetDualState(cfg: DualBudgetConfig, sessionID: string): DualBudgetState
isKilled(sessionID: string): boolean   // read-only; LRU-refresh only if present
markKilled(sessionID: string): void
clearKilled(sessionID: string): boolean // /budget-refresh: drop the sticky marker
assertNotKilled(sessionID: string): void // throws if killed
killedSessionCount(): number           // diagnostics only
```

## 5. Boundaries (honest limits)

- **Kill markers are in-memory; consumption baseline is durable**: the sticky
  kill set still resets on process restart. Raw counters/snapshots are also
  in-memory, but `/budget-refresh` records a per-session baseline in
  `session-state.ts`, so after a reconnect the host's cumulative total is
  reduced by that baseline instead of resurrecting the old consumption.
  Configured soft/hard limits are never changed by a refresh.
- **/budget-refresh is the recovery path**: it clears the kill marker and
  captures the current raw usage as the new baseline. Run it from the TUI
  (`/budget-refresh`) or the `budget.reset` RPC; the RPC is not gated by the
  budget hook, so it also works while the session is hard-killed. Use
  `clearKilled(sessionID)` from `budget.ts` + `resetUsage(sessionID)` from
  `usage.ts` when wiring another client.
- **Non-tool consumption cannot be intercepted**: only `tool.execute.after`
  events accumulate usage. Prompt/context tokens consumed outside tool calls
  (idle context growth, host-side summarization, direct LLM calls that emit no
  tool event) are invisible to both tracks and can overshoot either limit
  before the next gate fires. Numbers are therefore a lower bound, not an
  exact ledger.
- **Estimate fallback**: when the host reports no numeric `tokens`, usage
  comes from the `ceil(len/4)` transcript heuristic (`estimated=true` in
  `usage.ts`) — label such numbers as approximate downstream.
- **LRU eviction**: the killed set holds ≤ 50 sessions; the least-recently
  touched entry is evicted past 50. An evicted-then-idle session loses its
  marker (and, if its usage row was also evicted, recounts from zero). Hot
  sessions refresh recency on every gate read, so this only affects long-idle
  sessions.
- **Invalid limits never block**: non-finite / `<= 0` limits are replaced by
  defaults (`soft 100k tokens`, `hard 200k tokens`); checks themselves never
  throw except `assertNotKilled` on a killed session.
