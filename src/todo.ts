// src/todo.ts — per-session fail-closed todo list.
//
// Copies the core design of prevalentWare/opencode-goal-plugin, trimmed to
// todo-list only for this lane:
//   - single session -> single goal (key = sessionID), one active list max
//   - item-level state machine: pending -> doing -> done | skipped
//   - fail-closed completion: `done` requires non-empty evidence,
//     `skipped` requires non-empty reason; without them the transition throws
//   - `isCleared()` (every item terminal) is the pure signal the Orchestrator
//     uses to trigger the Assessor; this module never calls the Assessor itself
//   - `close()` + `snapshot()` / `restore()` support fork backup & rollback
//
// 4G / low-memory budget: pure in-memory Map, max 50 sessions LRU-evicted,
// no timers, no background work, zero runtime dependencies.

export type TodoStatus = "pending" | "doing" | "done" | "skipped";

export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
  /** Completion proof for `done`, or `skipped: <reason>` for `skipped`. */
  evidence?: string;
  updatedAt: number;
}

export interface TodoList {
  sessionID: string;
  objective: string;
  items: TodoItem[];
  closed: boolean;
  createdAt: number;
  updatedAt: number;
  /**
   * Mutation counter, bumped on every create/add/update/setStatus/close/
   * restore. Callers MUST bind cleared conclusions to this revision:
   * addItem (or any mutation) bumps it, so a prior cleared verdict whose
   * revision no longer matches is stale and must not be treated as acceptance.
   */
  revision: number;
}

/** Deep-copy snapshot for fork backup / rollback. JSON-safe. */
export interface TodoSnapshot extends TodoList {
  snapshottedAt: number;
}

export interface SetStatusOptions {
  /** Required when next === "done". Test output, file path, command result… */
  evidence?: string;
  /** Required when next === "skipped". Why the item is dropped. */
  reason?: string;
}

export type TodoPatch = Pick<Partial<TodoItem>, "title">;

/**
 * Legacy shape kept in src/index.ts (`TodoStore` placeholder, lines ~247-259):
 *   list(): Promise<TodoItem[]> / add(title) / update(id, patch).
 * Use {@link asLegacyTodoStore} to bridge one session to that signature.
 */
export interface LegacyTodoItem {
  id: string;
  title: string;
  done: boolean;
}

const MAX_SESSIONS = 50;

let idCounter = 0;
function nextId(): string {
  idCounter = (idCounter + 1) % 0xffffff;
  const rand = Math.floor(Math.random() * 0xffffff).toString(36);
  return `t_${Date.now().toString(36)}_${idCounter.toString(36)}${rand}`;
}

function mustSession(sessionID: string): string {
  const s = (sessionID ?? "").trim();
  if (!s) throw new Error("todo: sessionID is required.");
  return s;
}

function mustTitle(title: string): string {
  const t = (title ?? "").trim();
  if (!t) throw new Error("todo: title must not be empty.");
  if (t.length > 500) throw new Error("todo: title exceeds 500 chars.");
  return t;
}

function cloneItem(item: TodoItem): TodoItem {
  return { ...item };
}

function cloneList(list: TodoList): TodoList {
  return { ...list, revision: list.revision ?? 0, items: list.items.map(cloneItem) };
}

export class TodoMemoryStore {
  private readonly lists = new Map<string, TodoList>();

  /** LRU touch: most-recently-used session moves to the tail. */
  private touch(sessionID: string, list: TodoList): void {
    this.lists.delete(sessionID);
    this.lists.set(sessionID, list);
  }

  private evictIfNeeded(): void {
    while (this.lists.size > MAX_SESSIONS) {
      const oldest = this.lists.keys().next();
      if (oldest.done) break;
      this.lists.delete(oldest.value);
    }
  }

  private get(sessionID: string): TodoList {
    const key = mustSession(sessionID);
    const list = this.lists.get(key);
    if (!list) throw new Error(`todo: no list for session "${key}". Call createList() first.`);
    this.touch(key, list);
    return list;
  }

  /** Create the single goal list for a session. Throws if an open list exists. */
  createList(sessionID: string, objective: string, items: string[] = []): TodoList {
    const key = mustSession(sessionID);
    const goal = (objective ?? "").trim();
    if (!goal) throw new Error("todo: objective must not be empty.");
    const existing = this.lists.get(key);
    if (existing && !existing.closed) {
      throw new Error(`todo: session "${key}" already has an open list. Close it first.`);
    }
    const now = Date.now();
    const list: TodoList = {
      sessionID: key,
      objective: goal,
      items: items.map((title) => ({
        id: nextId(),
        title: mustTitle(title),
        status: "pending" as TodoStatus,
        updatedAt: now,
      })),
      closed: false,
      createdAt: now,
      updatedAt: now,
      revision: 0,
    };
    this.lists.delete(key);
    this.lists.set(key, list);
    this.evictIfNeeded();
    return cloneList(list);
  }

  /** Append one item. Throws on closed list. Bumps revision: any prior cleared conclusion is stale afterwards. */
  addItem(sessionID: string, title: string): TodoItem {
    const list = this.get(sessionID);
    if (list.closed) throw new Error(`todo: list for session "${list.sessionID}" is closed.`);
    const item: TodoItem = {
      id: nextId(),
      title: mustTitle(title),
      status: "pending",
      updatedAt: Date.now(),
    };
    list.items.push(item);
    list.updatedAt = item.updatedAt;
    list.revision += 1;
    return cloneItem(item);
  }

  /**
   * Patch title only. Status transitions MUST go through setStatus()
   * (fail-closed: this is what blocks evidence-less completion).
   */
  updateItem(sessionID: string, id: string, patch: TodoPatch): TodoItem {
    const list = this.get(sessionID);
    if (list.closed) throw new Error(`todo: list for session "${list.sessionID}" is closed.`);
    const item = list.items.find((i) => i.id === id);
    if (!item) throw new Error(`todo: item "${id}" not found.`);
    if (item.status === "done" || item.status === "skipped") {
      throw new Error(`todo: terminal item "${id}" (${item.status}) is immutable.`);
    }
    if (patch.title !== undefined) item.title = mustTitle(patch.title);
    item.updatedAt = Date.now();
    list.updatedAt = item.updatedAt;
    list.revision += 1;
    return cloneItem(item);
  }

  /**
   * State machine:
   *   pending -> doing -> done | skipped   (pending -> done is FORBIDDEN: must go through doing)
   *   pending -> skipped  (direct skip allowed, still needs reason)
   *   doing   -> doing    (idempotent no-op)
   *   done/skipped -> *   (terminal, throws)
   *   doing -> pending    (reopen, allowed)
   *
   * Fail-closed: `done` without non-empty evidence throws;
   * `skipped` without non-empty reason throws (reason is stored as
   * `evidence = "skipped: <reason>"` so every terminal item carries proof).
   */
  setStatus(sessionID: string, id: string, next: TodoStatus, opts: SetStatusOptions = {}): TodoItem {
    const list = this.get(sessionID);
    if (list.closed) throw new Error(`todo: list for session "${list.sessionID}" is closed.`);
    const item = list.items.find((i) => i.id === id);
    if (!item) throw new Error(`todo: item "${id}" not found.`);
    const prev = item.status;
    if (prev === "done" || prev === "skipped") {
      throw new Error(`todo: terminal item "${id}" (${prev}) cannot transition to "${next}".`);
    }
    if (next === "pending") {
      if (prev !== "doing") throw new Error(`todo: illegal transition ${prev} -> pending (only doing -> pending may reopen).`);
      item.updatedAt = Date.now();
      list.updatedAt = item.updatedAt;
      list.revision += 1;
      return cloneItem(item);
    }
    if (next === "doing") {
      if (prev !== "pending" && prev !== "doing") {
        throw new Error(`todo: illegal transition ${prev} -> doing.`);
      }
      item.status = "doing";
      item.updatedAt = Date.now();
      list.updatedAt = item.updatedAt;
      list.revision += 1;
      return cloneItem(item);
    }
    if (next === "done") {
      if (prev !== "doing") {
        throw new Error(`todo: illegal transition ${prev} -> done (must go pending -> doing -> done; pending -> done is forbidden).`);
      }
      const evidence = (opts.evidence ?? "").trim();
      if (!evidence) throw new Error(`todo: fail-closed — item "${id}" needs evidence to mark done.`);
      item.status = "done";
      item.evidence = evidence;
      item.updatedAt = Date.now();
      list.updatedAt = item.updatedAt;
      list.revision += 1;
      return cloneItem(item);
    }
    // next === "skipped"
    const reason = (opts.reason ?? "").trim();
    if (!reason) throw new Error(`todo: fail-closed — item "${id}" needs a reason to skip.`);
    item.status = "skipped";
    item.evidence = `skipped: ${reason}`;
    item.updatedAt = Date.now();
    list.updatedAt = item.updatedAt;
    list.revision += 1;
    return cloneItem(item);
  }

  /** Read-only copy of a session's items (empty array when no list — never throws). */
  list(sessionID: string): TodoItem[] {
    const key = mustSession(sessionID);
    const list = this.lists.get(key);
    if (!list) return [];
    this.touch(key, list);
    return list.items.map(cloneItem);
  }

  /** Full list copy, or null when absent. Read-only. */
  getList(sessionID: string): TodoList | null {
    const key = mustSession(sessionID);
    const list = this.lists.get(key);
    if (!list) return null;
    this.touch(key, list);
    return cloneList(list);
  }

  /**
   * True when every item is terminal (done/skipped) and at least one item
   * exists. Pure predicate — no side effects. The Orchestrator polls this
   * after each setStatus() and triggers the Assessor on true.
   */
  isCleared(sessionID: string): boolean {
    const key = mustSession(sessionID);
    const list = this.lists.get(key);
    if (!list || list.items.length === 0) return false;
    this.touch(key, list);
    return list.items.every((i) => i.status === "done" || i.status === "skipped");
  }

  /** Mark the list closed (goal finished or abandoned). Closed lists reject mutations. Bumps revision. */
  close(sessionID: string): TodoList {
    const list = this.get(sessionID);
    list.closed = true;
    list.updatedAt = Date.now();
    list.revision += 1;
    return cloneList(list);
  }

  /**
   * Current mutation revision for a session (0 when no list — never throws).
   * Bind cleared conclusions to this: any mutation (notably addItem) bumps
   * it, so a conclusion whose revision no longer matches is stale.
   */
  revision(sessionID: string): number {
    const key = (sessionID ?? "").trim();
    if (!key) return 0;
    const list = this.lists.get(key);
    if (!list) return 0;
    this.touch(key, list);
    return list.revision ?? 0;
  }

  /** Deep-copy snapshot for fork backup. Returns null when no list exists. */
  snapshot(sessionID: string): TodoSnapshot | null {
    const list = this.getList(sessionID);
    if (!list) return null;
    return { ...list, items: list.items.map(cloneItem), snapshottedAt: Date.now() };
  }

  /** Roll back / restore from a snapshot (overwrites current list for that session). Bumps past the snapshot revision so pre-restore conclusions stay stale. */
  restore(snapshot: TodoSnapshot): TodoList {
    if (!snapshot || typeof snapshot.sessionID !== "string") {
      throw new Error("todo: invalid snapshot.");
    }
    const key = mustSession(snapshot.sessionID);
    const list: TodoList = {
      sessionID: key,
      objective: snapshot.objective,
      items: snapshot.items.map(cloneItem),
      closed: snapshot.closed,
      createdAt: snapshot.createdAt,
      updatedAt: Date.now(),
      revision: (snapshot.revision ?? 0) + 1,
    };
    this.lists.delete(key);
    this.lists.set(key, list);
    this.evictIfNeeded();
    return cloneList(list);
  }

  /** Current session count (for tests / memory-budget assertions). */
  get size(): number {
    return this.lists.size;
  }

  /** Drop one session (used by tests / explicit teardown only). */
  delete(sessionID: string): boolean {
    return this.lists.delete(mustSession(sessionID));
  }
}

/** Shared default store. Prefer constructing TodoMemoryStore per owner in tests. */
export const defaultTodoStore = new TodoMemoryStore();

function toLegacy(item: TodoItem): LegacyTodoItem {
  return { id: item.id, title: item.title, done: item.status === "done" };
}

/**
 * Bridge one session to the legacy `TodoStore` signature in src/index.ts
 * ({ list/add/update }) so the Orchestrator can swap the placeholder:
 *
 *   import { defaultTodoStore, asLegacyTodoStore } from "./todo.js";
 *   export const todoStore: TodoStore = asLegacyTodoStore(sessionID);
 *
 * Status transitions (doing/done/skipped) stay on TodoMemoryStore.setStatus().
 */
export function asLegacyTodoStore(
  sessionID: string,
  store: TodoMemoryStore = defaultTodoStore,
): {
  list(): Promise<LegacyTodoItem[]>;
  add(title: string): Promise<LegacyTodoItem>;
  update(id: string, patch: Partial<LegacyTodoItem>): Promise<LegacyTodoItem>;
} {
  return {
    async list(): Promise<LegacyTodoItem[]> {
      return store.list(sessionID).map(toLegacy);
    },
    async add(title: string): Promise<LegacyTodoItem> {
      return toLegacy(store.addItem(sessionID, title));
    },
    async update(id: string, patch: Partial<LegacyTodoItem>): Promise<LegacyTodoItem> {
      if (patch.done === true) {
        throw new Error("todo: use setStatus(id, \"done\", { evidence }) — direct done flag is rejected (fail-closed).");
      }
      return toLegacy(store.updateItem(sessionID, id, { title: patch.title }));
    },
  };
}
