#!/usr/bin/env node
// usage-sync.test.mjs — deterministic fixture test for src/usage-sync.ts.
//
// Covers the coordinator contract only (no host, no network, no DB):
//  1. host snapshot: capability gate, 2s TTL, single-flight, never a fake 0.
//  2. forced refresh while a read is in flight queues exactly ONE trailing
//     read (shared by every force caller in that window).
//  3. subtree: 15s throttle, subagent roots skipped, partial host pages are
//     NOT zero spend, force bypasses the throttle.
//  4. models: 4s TTL, last-good on failure, force coalescing.
//  5. invalidation: a read that started before invalidate() is never written
//     back (post-rollback safety); a later read writes fresh data.
//
// Run: TMPDIR=$HOME/tmp node scripts/usage-sync.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const TMP_BASE = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TMP_BASE, { recursive: true })
// Unique per run: a concurrent/replayed test must never share emitted files.
const OUT = fs.mkdtempSync(path.join(TMP_BASE, "nightmare-usage-sync-test-"))
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

function transpile(file, outName) {
  const source = fs.readFileSync(path.join(REPO, "src", file), "utf8")
  const result = ts.transpileModule(source, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      esModuleInterop: true,
    },
  })
  const diagnostics = result.diagnostics ?? []
  if (diagnostics.length > 0) {
    const text = diagnostics
      .slice(0, 10)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
      .join("\n")
    throw new Error(`${file} transpile failed:\n${text}`)
  }
  // The .ts graph uses NodeNext ".js" specifiers; in the isolated tmp dir the
  // emitted files are .mjs, so point the runtime import at the real filename.
  const output = result.outputText.replaceAll('"./subtree-usage.js"', '"./subtree-usage.mjs"')
  fs.writeFileSync(path.join(OUT, outName), output)
}

function compile() {
  transpile("subtree-usage.ts", "subtree-usage.mjs")
  transpile("usage-sync.ts", "usage-sync.mjs")
}

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(err && err.stack ? err.stack : String(err))
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const flush = () => new Promise((r) => setImmediate(r))

/** Fake usage store + fake host reads, all observable. */
function harness(overrides = {}) {
  // Start well past both TTLs so the first call is never mistaken for a
  // throttled repeat (syncedAt starts at 0, like a fresh process).
  let clock = 1_000_000
  const now = () => clock
  const advance = (ms) => { clock += ms }
  const state = {
    host: new Map(),
    hostReads: [],
    subtreeWrites: [],
    recorded: [],
    seenTokens: [],
  }
  const deps = {
    now,
    isSubagentSession: () => false,
    listSessions: async () => [],
    readSessionUsage: async (sid) => {
      state.hostReads.push(sid)
      return { cost: 1, tokens: { input: 10, output: 5 } }
    },
    readSessionMessages: null,
    recordHostUsage: (sid, cost, tokens) => {
      state.recorded.push({ sid, cost, tokens })
      state.seenTokens.push(tokens)
      state.host.set(sid, { cost, tokens })
      return state.host.get(sid)
    },
    getHostUsage: (sid) => state.host.get(sid) ?? null,
    setSubtreeUsage: (sid, tokens, usd) => {
      state.subtreeWrites.push({ sid, tokens, usd })
    },
    aggregateModelUsage: () => [],
    ...overrides,
  }
  return { deps, state, now, advance }
}

const tokensOf = (input) => ({ input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

async function main() {
  compile()
  const { createUsageSync } = await import(pathToFileURL(path.join(OUT, "usage-sync.mjs")).href)

  // ---------------------------------------------------------------- host
  await test("host: no session.get capability means false and no reads", async () => {
    const h = harness({ readSessionUsage: null })
    const sync = createUsageSync(h.deps)
    assert.equal(await sync.syncHostUsage("s1", true), false)
    assert.equal(h.state.hostReads.length, 0)
    assert.equal(h.state.recorded.length, 0)
  })

  await test("host: 2s TTL serves the cached snapshot, then refetches", async () => {
    const h = harness()
    const sync = createUsageSync(h.deps)
    assert.equal(await sync.syncHostUsage("s1"), true)
    assert.equal(h.state.hostReads.length, 1)
    h.advance(1_999)
    assert.equal(await sync.syncHostUsage("s1"), true)
    assert.equal(h.state.hostReads.length, 1, "within TTL no host read")
    h.advance(1)
    assert.equal(await sync.syncHostUsage("s1"), true)
    assert.equal(h.state.hostReads.length, 2, "TTL expiry refetches")
    assert.equal(h.state.recorded.length, 2)
  })

  await test("host: concurrent non-forced calls share one read", async () => {
    const gate = deferred()
    const h = harness({
      readSessionUsage: async (sid) => {
        h.state.hostReads.push(sid)
        await gate.promise
        return { cost: 2, tokens: tokensOf(7) }
      },
    })
    const sync = createUsageSync(h.deps)
    const a = sync.syncHostUsage("s1")
    const b = sync.syncHostUsage("s1")
    assert.equal(h.state.hostReads.length, 1)
    gate.resolve()
    assert.deepEqual(await Promise.all([a, b]), [true, true])
    assert.equal(h.state.hostReads.length, 1)
    assert.equal(h.state.recorded.length, 1)
  })

  await test("host: force during in-flight queues exactly one trailing read", async () => {
    const first = deferred()
    const second = deferred()
    let reads = 0
    const h = harness({
      readSessionUsage: async (sid) => {
        reads += 1
        h.state.hostReads.push(sid)
        if (reads === 1) await first.promise
        else await second.promise
        return { cost: reads, tokens: tokensOf(reads) }
      },
    })
    const sync = createUsageSync(h.deps)
    const initial = sync.syncHostUsage("s1")
    assert.equal(reads, 1)
    const f1 = sync.syncHostUsage("s1", true)
    const f2 = sync.syncHostUsage("s1", true)
    assert.equal(f1, f2, "both force callers share the same trailing read")
    assert.equal(reads, 1, "nothing starts before the first read settles")
    first.resolve()
    await flush()
    assert.equal(reads, 2, "exactly one trailing read")
    second.resolve()
    assert.deepEqual(await Promise.all([initial, f1, f2]), [true, true, true])
    assert.equal(h.state.recorded.length, 2)
    assert.equal(h.state.host.get("s1").tokens.input, 2, "last write is the trailing snapshot")
  })

  await test("host: invalidate cancels a queued trailing force read", async () => {
    const gate = deferred()
    let reads = 0
    const h = harness({
      readSessionUsage: async (sid) => {
        reads += 1
        h.state.hostReads.push(sid)
        await gate.promise
        return { cost: 1, tokens: tokensOf(1) }
      },
    })
    const sync = createUsageSync(h.deps)
    const initial = sync.syncHostUsage("s1")
    const forced = sync.syncHostUsage("s1", true)
    assert.equal(reads, 1, "trailing queued behind the in-flight read")
    sync.invalidate("s1")
    gate.resolve()
    assert.equal(await forced, false, "cancelled queued read reports no refresh")
    await initial
    assert.equal(reads, 1, "cancelled trailing never starts a host read")
    assert.equal(h.state.recorded.length, 0, "no stale write")
  })

  await test("host: a token-less payload is unknown, never a measured 0", async () => {
    let payload = { cost: 3 }
    const h = harness({ readSessionUsage: async () => payload })
    const sync = createUsageSync(h.deps)
    assert.equal(await sync.syncHostUsage("s1", true), false)
    assert.equal(h.state.recorded.length, 0, "no fake 0 snapshot")
    payload = { cost: 3, tokens: tokensOf(4) }
    assert.equal(await sync.syncHostUsage("s1", true), true)
    assert.equal(h.state.recorded.length, 1)
  })

  await test("host: invalidate drops an in-flight pre-rollback write", async () => {
    const gate = deferred()
    let stale = true
    let reads = 0
    const h = harness({
      readSessionUsage: async () => {
        reads += 1
        if (reads === 1) {
          await gate.promise
          return { cost: 9, tokens: tokensOf(99) }
        }
        stale = false
        return { cost: 1, tokens: tokensOf(1) }
      },
    })
    const sync = createUsageSync(h.deps)
    const pending = sync.syncHostUsage("s1", true)
    sync.invalidate("s1")
    gate.resolve()
    assert.equal(await pending, false)
    assert.equal(stale, true, "the pre-invalidate read was the one resolved")
    assert.equal(h.state.recorded.length, 0, "stale read never overwrites post-rollback state")
    // A fresh read after invalidate is allowed and wins.
    assert.equal(await sync.syncHostUsage("s1", true), true)
    assert.equal(h.state.recorded.length, 1)
    assert.equal(h.state.host.get("s1").tokens.input, 1, "post-invalidate read wrote fresh data")
  })

  // ------------------------------------------------------------- subtree
  const tree = [
    { id: "root", parentID: null, tokens: { input: 100 }, cost: 1 },
    { id: "child-a", parentID: "root", tokens: { input: 10 }, cost: 0.5 },
    { id: "child-b", parentID: "root", tokens: { input: 5 }, cost: 0.25 },
  ]

  await test("subtree: subagent roots are skipped without a host walk", async () => {
    let lists = 0
    const h = harness({ isSubagentSession: (sid) => sid === "child-a", listSessions: async () => { lists += 1; return tree } })
    const sync = createUsageSync(h.deps)
    await sync.syncSubtreeUsage("child-a", true)
    assert.equal(lists, 0)
    assert.equal(h.state.subtreeWrites.length, 0)
  })

  await test("subtree: writes child-only totals and throttles for 15s", async () => {
    let lists = 0
    const h = harness({ listSessions: async () => { lists += 1; return tree } })
    const sync = createUsageSync(h.deps)
    await sync.syncSubtreeUsage("root")
    assert.deepEqual(h.state.subtreeWrites, [{ sid: "root", tokens: 15, usd: 0.75 }])
    h.advance(14_999)
    await sync.syncSubtreeUsage("root")
    assert.equal(lists, 1, "throttled")
    await sync.syncSubtreeUsage("root", true)
    assert.equal(lists, 2, "force bypasses the throttle")
    assert.equal(h.state.subtreeWrites.length, 2)
  })

  await test("subtree: a partial page without the root is not zero spend", async () => {
    let page = tree
    const h = harness({ listSessions: async () => page })
    const sync = createUsageSync(h.deps)
    await sync.syncSubtreeUsage("root")
    assert.equal(h.state.subtreeWrites.length, 1)
    h.advance(15_000)
    page = tree.filter((s) => s.id !== "root")
    await sync.syncSubtreeUsage("root")
    assert.equal(h.state.subtreeWrites.length, 1, "last good totals preserved")
  })

  await test("subtree: invalidate drops an in-flight pre-rollback write", async () => {
    const gate = deferred()
    const h = harness({
      listSessions: async () => {
        await gate.promise
        return tree
      },
    })
    const sync = createUsageSync(h.deps)
    const pending = sync.syncSubtreeUsage("root", true)
    sync.invalidate("root")
    gate.resolve()
    await pending
    assert.equal(h.state.subtreeWrites.length, 0)
  })

  await test("subtree: force during in-flight queues one trailing walk", async () => {
    const first = deferred()
    let walks = 0
    const h = harness({
      listSessions: async () => {
        walks += 1
        if (walks === 1) await first.promise
        return tree
      },
    })
    const sync = createUsageSync(h.deps)
    const initial = sync.syncSubtreeUsage("root")
    const f1 = sync.syncSubtreeUsage("root", true)
    const f2 = sync.syncSubtreeUsage("root", true)
    assert.equal(f1, f2)
    assert.equal(walks, 1)
    first.resolve()
    await Promise.all([initial, f1, f2])
    assert.equal(walks, 2, "exactly one trailing walk")
    assert.equal(h.state.subtreeWrites.length, 2)
  })

  await test("subtree: invalidate cancels a queued trailing walk", async () => {
    const gate = deferred()
    let walks = 0
    const h = harness({
      listSessions: async () => {
        walks += 1
        await gate.promise
        return tree
      },
    })
    const sync = createUsageSync(h.deps)
    const initial = sync.syncSubtreeUsage("root")
    const forced = sync.syncSubtreeUsage("root", true)
    assert.equal(walks, 1)
    sync.invalidate("root")
    gate.resolve()
    await Promise.all([initial, forced])
    assert.equal(walks, 1, "cancelled trailing never walks the host tree")
    assert.equal(h.state.subtreeWrites.length, 0, "no stale write")
  })

  // -------------------------------------------------------------- models
  await test("models: 4s TTL and no-reader null", async () => {
    let calls = 0
    const h = harness({
      readSessionMessages: async () => { calls += 1; return [] },
      aggregateModelUsage: () => [{ providerID: "p", modelID: "m", tokens: tokensOf(1), total: 1, usd: 0, messages: 1 }],
    })
    const sync = createUsageSync(h.deps)
    const first = await sync.collectModels("s1")
    assert.equal(first.ok, true)
    assert.equal(first.rows.length, 1)
    h.advance(3_999)
    await sync.collectModels("s1")
    assert.equal(calls, 1, "cached within TTL")
    h.advance(1)
    await sync.collectModels("s1")
    assert.equal(calls, 2)

    const noReader = createUsageSync(harness({ readSessionMessages: null }).deps)
    assert.equal(await noReader.collectModels("s1", true), null)
  })

  await test("models: failure keeps the last good scan", async () => {
    let fail = false
    const h = harness({
      readSessionMessages: async () => { if (fail) throw new Error("boom"); return [] },
      aggregateModelUsage: () => [{ providerID: "p", modelID: "m", tokens: tokensOf(2), total: 2, usd: 0, messages: 1 }],
    })
    const sync = createUsageSync(h.deps)
    const good = await sync.collectModels("s1")
    fail = true
    const after = await sync.collectModels("s1", true)
    assert.equal(after, good, "last good scan returned, not null")
  })

  await test("models: invalidate does not cache a pre-rollback scan", async () => {
    const gate = deferred()
    const h = harness({
      readSessionMessages: async () => { await gate.promise; return [] },
      aggregateModelUsage: () => [{ providerID: "old", modelID: "m", tokens: tokensOf(3), total: 3, usd: 0, messages: 1 }],
    })
    const sync = createUsageSync(h.deps)
    const pending = sync.collectModels("s1", true)
    sync.invalidate("s1")
    gate.resolve()
    assert.equal(await pending, null, "stale scan never enters the cache")
  })

  await test("models: invalidate cancels a queued trailing scan", async () => {
    const gate = deferred()
    let reads = 0
    const h = harness({
      readSessionMessages: async () => {
        reads += 1
        await gate.promise
        return []
      },
      aggregateModelUsage: () => [{ providerID: "old", modelID: "m", tokens: tokensOf(1), total: 1, usd: 0, messages: 1 }],
    })
    const sync = createUsageSync(h.deps)
    const initial = sync.collectModels("s1")
    const forced = sync.collectModels("s1", true)
    assert.equal(reads, 1)
    sync.invalidate("s1")
    gate.resolve()
    assert.equal(await forced, null, "cancelled queued scan returns last good (none)")
    assert.equal(await initial, null, "pre-invalidate scan is not cached")
    assert.equal(reads, 1, "cancelled trailing never reads history")
  })

  await test("models: force during in-flight queues one trailing scan", async () => {
    const first = deferred()
    let reads = 0
    const h = harness({
      readSessionMessages: async () => { reads += 1; if (reads === 1) await first.promise; return [] },
      aggregateModelUsage: () => [],
    })
    const sync = createUsageSync(h.deps)
    const initial = sync.collectModels("s1")
    const f1 = sync.collectModels("s1", true)
    const f2 = sync.collectModels("s1", true)
    assert.equal(f1, f2)
    assert.equal(reads, 1)
    first.resolve()
    await Promise.all([initial, f1, f2])
    assert.equal(reads, 2)
  })

  await test("invalidate(): all-session form bumps the global generation", async () => {
    const gate = deferred()
    const h = harness({
      readSessionUsage: async () => { await gate.promise; return { cost: 1, tokens: tokensOf(1) } },
    })
    const sync = createUsageSync(h.deps)
    const a = sync.syncHostUsage("s1", true)
    const b = sync.syncHostUsage("s2", true)
    sync.invalidate()
    gate.resolve()
    assert.deepEqual(await Promise.all([a, b]), [false, false])
    assert.equal(h.state.recorded.length, 0)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  return failed === 0 ? 0 : 1
}

let code
try {
  code = await main()
} finally {
  fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
process.exit(code)
