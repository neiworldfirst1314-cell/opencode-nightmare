# TODO lane — per-session fail-closed todo list

Copies the core design of `prevalentWare/opencode-goal-plugin`, trimmed to the
todo list only. No auto-continue / idle logic in this lane.

## Key rule

- Key = `sessionID`. One session holds at most **one active list**
  (single session → single goal). `createList()` throws while an open list
  exists; `close()` it first, then re-create.
- Completion is **fail-closed**: `done` without `evidence` throws,
  `skipped` without `reason` throws. There is no path that marks an item
  terminal without proof.

## State

Item:

```ts
{ id, title, status: "pending" | "doing" | "done" | "skipped", evidence?, updatedAt }
```

List level:

```ts
{ sessionID, objective, items, closed }
```

## State machine

```text
pending ──▶ doing ──▶ done      (done needs evidence)
  │           │
  │           └─────▶ skipped   (skipped needs reason, stored as evidence="skipped: <reason>")
  └──────────────▶ skipped      (direct skip allowed, still needs reason)

doing ──▶ pending               (reopen, allowed)
doing ──▶ doing                 (idempotent no-op)
done / skipped ──▶ *            (terminal: any transition throws; updateItem also throws)
```

`updateItem()` patches **title only**. Status changes must go through
`setStatus()` — this is what makes evidence-less completion impossible,
including via the legacy `update(id, { done: true })` bridge (rejected).

## API (src/todo.ts → TodoMemoryStore)

| Method | Signature | Notes |
|---|---|---|
| `createList` | `(sessionID, objective, items?: string[])` | throws on empty objective / open list exists |
| `addItem` | `(sessionID, title)` | throws on closed list |
| `updateItem` | `(sessionID, id, { title? })` | title only; terminal items immutable |
| `setStatus` | `(sessionID, id, status, { evidence?, reason? })` | enforces machine + fail-closed |
| `list` | `(sessionID)` | read-only copies; `[]` when absent (never throws) |
| `getList` | `(sessionID)` | full-list copy or `null` |
| `isCleared` | `(sessionID)` → `boolean` | all items `done`/`skipped` + non-empty; pure, no side effects |
| `close` | `(sessionID)` | marks `closed`; mutations rejected afterwards |
| `snapshot` | `(sessionID)` → `TodoSnapshot \| null` | deep copy for fork backup |
| `restore` | `(snapshot)` | overwrite rollback for that session |

## Memory budget (4G lane)

- Pure in-memory `Map<string, TodoList>`, **≤ 50 sessions LRU** (oldest evicted).
- No timers, no intervals, no background tasks, zero runtime dependencies.
- All reads return deep copies — callers cannot mutate store state.

## Wiring (Orchestrator merges into src/index.ts)

1. Replace the `todoStore` placeholder (`TodoStore` interface + empty const,
   ~lines 247-259) — keep the exported names, swap the body:

```ts
import { defaultTodoStore, asLegacyTodoStore } from "./todo.js";
import type { TodoMemoryStore } from "./todo.js";

// Drop-in for the placeholder: same list/add/update shape, session-scoped.
export const todoStore: TodoStore = asLegacyTodoStore(currentSessionID, defaultTodoStore);
```

`asLegacyTodoStore.update(id, { done: true })` throws and redirects to
`setStatus(id, "done", { evidence })` — legacy callers cannot bypass evidence.

2. Trigger the Assessor when the list clears (poll after each mutation):

```ts
import { defaultTodoStore } from "./todo.js";

defaultTodoStore.setStatus(sessionID, id, "done", { evidence: testOutput });
if (defaultTodoStore.isCleared(sessionID)) {
  await assesser.verify(sessionID, defaultTodoStore.snapshot(sessionID));
}
```

3. Fork backup / rollback:

```ts
const snap = defaultTodoStore.snapshot(sessionID); // before fork
defaultTodoStore.restore(snap);                     // on rollback (snapshot !== null)
defaultTodoStore.delete(sessionID);                 // rollback when the fork had NO list
defaultTodoStore.close(sessionID);                  // goal finished
```

`snapshot()` returns `null` when the session has no list yet, so a fork taken
before `createList` (that is exactly what `nightmare_todo_create` does) is a
"no list" snapshot. Rolling that back must remove the list created afterwards —
`rollbackTodoSession` calls `delete()` in that case and reports `restored:true`
so "back to before the task" is real, not a silent no-op.

## Non-goals (explicitly out of this lane)

- Auto-continue / idle detection (stays unimplemented).
- Assessor itself (only the `isCleared()` trigger signal is provided here).
- Persistence (memory only; snapshot/restore is the handoff to whoever persists).
