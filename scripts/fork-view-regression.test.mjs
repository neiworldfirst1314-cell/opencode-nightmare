#!/usr/bin/env node
// fork-view-regression.test.mjs — fork structure view + fork policy guards.
//
// What this pins down:
//  1. `buildForkView` is a pure tree/summary builder: ancestors + descendants
//     (parentID and native fork edges), current marker, cycle safety, 50-node cap.
//  2. No fork data → `hasFork:false` (honest, never a zero-filled snapshot);
//     subagent sessions say forks are disabled.
//  3. Subagent sessions never fork: `nightmare_todo_fork` / `nightmare_run start`
//     are refused and `nightmare_todo_create` creates the list without a snapshot.
//  4. `nightmare_todo_create` only snapshots after the user agreed (confirm:true).
//  5. `fork.view` RPC + `nightmare_fork_view` tool return the same read-only view.
//
// Run: node scripts/fork-view-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-fork-view-test")
const OUT_INDEX = path.join(os.tmpdir(), "opencode", "nightmare-fork-view-index-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

const LINK_PRIVILEGE_CODES = new Set(["EPERM", "EACCES", "UNKNOWN"])

function linkNodeModules(src, dest) {
  const preferred = process.platform === "win32" ? "junction" : "dir"
  const fallback = preferred === "junction" ? "dir" : "junction"
  try {
    fs.symlinkSync(src, dest, preferred)
  } catch (first) {
    if (!LINK_PRIVILEGE_CODES.has(first && first.code)) throw first
    fs.symlinkSync(src, dest, fallback)
  }
}

function unlinkDirLink(link) {
  let st
  try {
    st = fs.lstatSync(link)
  } catch {
    return
  }
  if (!st.isSymbolicLink()) return
  try {
    fs.unlinkSync(link)
  } catch (e) {
    if (process.platform !== "win32") throw e
    fs.rmdirSync(link)
  }
}

function compileInto(outDir, roots) {
  unlinkDirLink(path.join(outDir, "node_modules"))
  fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(outDir, { recursive: true })
  linkNodeModules(path.join(REPO, "node_modules"), path.join(outDir, "node_modules"))
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    outDir,
    rootDir: path.join(REPO, "src"),
    strict: true,
    skipLibCheck: true,
    types: ["node"],
    esModuleInterop: true,
    noEmit: false,
  }
  const program = ts.createProgram(roots.map((f) => path.join(REPO, f)), options)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length > 0) {
    for (const d of diagnostics.slice(0, 10)) {
      console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"))
    }
    throw new Error(`typecheck failed with ${diagnostics.length} diagnostic(s)`)
  }
  const emit = program.emit()
  if (emit.emitSkipped) throw new Error("emit skipped")
}

const loadFrom = (dir, rel) => import(pathToFileURL(path.join(dir, rel)).href)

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

async function main() {
  compileInto(OUT, ["src/fork-view.ts"])
  const { buildForkView, MAX_TREE_NODES } = await loadFrom(OUT, "fork-view.js")

  const sessions = [
    { id: "ses_root", parentID: null, title: "root" },
    { id: "ses_child", parentID: "ses_root", title: "child" },
    { id: "ses_grand", parentID: "ses_child", title: "grand" },
    { id: "ses_fork", parentID: null, forkSessionID: "ses_root", title: "native fork" },
    { id: "ses_unrelated", parentID: null, title: "other tree" },
  ]
  const base = { run: null, fork: null, sessions }

  await test("tree: current + descendants (parent and native fork edges), unrelated excluded", () => {
    const view = buildForkView({ ...base, sessionID: "ses_root", isSubagent: false })
    assert.equal(view.sessionID, "ses_root")
    const ids = view.tree.map((n) => n.id)
    assert.ok(ids.includes("ses_child"))
    assert.ok(ids.includes("ses_grand"))
    assert.ok(ids.includes("ses_fork"))
    assert.ok(!ids.includes("ses_unrelated"))
    assert.equal(view.tree.find((n) => n.current)?.id, "ses_root")
    assert.equal(view.tree.find((n) => n.id === "ses_child")?.depth, 1)
    assert.equal(view.tree.find((n) => n.id === "ses_grand")?.depth, 2)
    assert.equal(view.tree.find((n) => n.id === "ses_fork")?.forkSessionID, "ses_root")
    assert.equal(view.tree.find((n) => n.id === "ses_fork")?.subagent, false, "native fork is not a subagent")
  })

  await test("tree: ancestors of a deep session are included above it", () => {
    const view = buildForkView({ ...base, sessionID: "ses_grand", isSubagent: true })
    const ids = view.tree.map((n) => n.id)
    assert.deepEqual(ids.slice(0, 3), ["ses_root", "ses_child", "ses_grand"])
    assert.equal(view.tree.find((n) => n.current)?.id, "ses_grand")
    assert.equal(view.tree[0].depth < 0, true)
  })

  await test("tree: a native fork includes its source and deep trees keep the current session", () => {
    const native = buildForkView({ ...base, sessionID: "ses_fork", isSubagent: false })
    assert.deepEqual(native.tree.map(n => n.id), ["ses_root", "ses_fork"])
    const chain = Array.from({ length: 70 }, (_, i) => ({ id: `s${i}`, parentID: i ? `s${i-1}` : null }))
    const deep = buildForkView({ ...base, sessions: chain, sessionID: "s69", isSubagent: true })
    assert.equal(deep.truncated, true)
    assert.equal(deep.tree.length, MAX_TREE_NODES)
    assert.equal(deep.tree.at(-1).current, true)
  })

  await test("tree: cycles cannot hang and nodes are capped", () => {
    const cyc = [
      { id: "a", parentID: "b", title: "a" },
      { id: "b", parentID: "a", title: "b" },
    ]
    const v = buildForkView({ ...base, sessions: cyc, sessionID: "a", isSubagent: false })
    assert.ok(v.tree.length <= 2)

    const many = [{ id: "root", parentID: null, title: "root" }]
    for (let i = 0; i < 80; i += 1) many.push({ id: `c${i}`, parentID: "root", title: `c${i}` })
    const capped = buildForkView({ ...base, sessions: many, sessionID: "root", isSubagent: false })
    assert.equal(capped.tree.length, MAX_TREE_NODES)
    assert.equal(capped.truncated, true)
  })

  await test("summary: no fork stays honest; snapshot counts todo/usage", () => {
    const empty = buildForkView({ ...base, sessionID: "ses_root", isSubagent: false })
    assert.equal(empty.fork.hasFork, false)
    assert.match(empty.note, /not forked/i)

    const view = buildForkView({
      ...base,
      sessionID: "ses_root",
      isSubagent: false,
      run: { runID: "run_x", stage: "forked" },
      fork: { takenAt: "2026-12-12T08:00:00.000Z", todos: [{ done: true }, { done: false }], usage: { tokens: 1200, usd: 0.5 }, truncated: false },
    })
    assert.equal(view.fork.hasFork, true)
    assert.equal(view.fork.runID, "run_x")
    assert.equal(view.fork.stage, "forked")
    assert.equal(view.fork.todoTotal, 2)
    assert.equal(view.fork.todoDone, 1)
    assert.equal(view.fork.tokens, 1200)
    assert.equal(view.fork.usd, 0.5)
  })

  await test("summary: subagent sessions explain that forks are disabled", () => {
    const view = buildForkView({ ...base, sessionID: "ses_child", isSubagent: true })
    assert.equal(view.isSubagent, true)
    assert.match(view.note, /subagent/i)
  })

  // ---------------------------------------------------------------- wiring
  compileInto(OUT_INDEX, ["src/index.ts"])
  const index = await loadFrom(OUT_INDEX, "index.js")

  const prev = {
    config: process.env.NIGHTMARE_CONFIG,
    state: process.env.NIGHTMARE_SESSION_STATE,
    confirm: process.env.NIGHTMARE_FORK_CONFIRM,
  }
  const workDir = path.join(os.tmpdir(), "opencode")
  const configPath = path.join(workDir, `nightmare-fork-view-${process.pid}.json`)
  const statePath = path.join(workDir, `nightmare-fork-view-${process.pid}.state.json`)
  fs.mkdirSync(workDir, { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify({ disabledTools: [] }))
  process.env.NIGHTMARE_CONFIG = configPath
  process.env.NIGHTMARE_SESSION_STATE = statePath
  delete process.env.NIGHTMARE_FORK_CONFIRM

  const hostSessions = [
    { id: "ses_root", parentID: null, title: "root" },
    { id: "ses_child", parentID: "ses_root", title: "child" },
    { id: "ses_fork", parentID: null, fork: { sessionID: "ses_root" }, title: "native fork" },
  ]
  const makeHost = () => ({
    session: {
      list: async () => hostSessions,
      get: async (input) => {
        const sid = input && input.sessionID
        const row = hostSessions.find((s) => s.id === sid)
        return row ? { id: row.id, parentID: row.parentID, title: row.title } : { id: sid }
      },
      generate: async () => ({ text: "{}" }),
      context: async () => [],
      hook: async () => {},
    },
    tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
    event: { subscribe: async function* () {} },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  })

  try {
    const build = (name) => index.buildNightmare(makeHost(), path.join(workDir, `inst-${name}`))

    await test("view identifies an existing child without a session.created event", async () => {
      const b = await build("existing")
      const reply = await b.rpcHandlers["fork.view"]({ sessionID: "ses_child" })
      assert.equal(reply.view.isSubagent, true)
    })

    await test("guards: subagent can never fork and todo_create skips the snapshot", async () => {
      const b = await build("child")
      const ctx = { sessionID: "ses_child" }
      await assert.rejects(
        b.tools.nightmare_todo_fork.execute({ confirm: true }, ctx),
        /subagent|never fork/i,
      )
      await assert.rejects(
        b.tools.nightmare_run.execute({ op: "start", confirm: true }, ctx),
        /subagent|never fork/i,
      )
      const created = await b.tools.nightmare_todo_create.execute(
        { objective: "child work", items: ["a"], confirm: true },
        ctx,
      )
      assert.equal(created.forked, false)
      assert.match(created.forkNote, /subagent/i)
    })

    await test("policy: todo_create only snapshots after the user agreed", async () => {
      const b = await build("confirm")
      const ctx = { sessionID: "ses_policy" }
      const plain = await b.tools.nightmare_todo_create.execute({ objective: "x", items: ["a"] }, ctx)
      assert.equal(plain.forked, false)
      assert.match(plain.forkNote, /confirmation/i)

      const confirmed = await b.tools.nightmare_todo_create.execute(
        { objective: "y", items: ["b"], confirm: true },
        { sessionID: "ses_policy2" },
      )
      assert.equal(confirmed.forked, true)
      assert.match(confirmed.forkNote, /已备份/)
    })

    await test("fork.view RPC + nightmare_fork_view tool expose the same structure", async () => {
      const b = await build("view")
      const ctx = { sessionID: "ses_root" }
      const reply = await b.rpcHandlers["fork.view"]({ sessionID: "ses_root" })
      assert.equal(reply.ok, true)
      const view = reply.view
      assert.equal(view.sessionID, "ses_root")
      assert.ok(view.tree.some((n) => n.id === "ses_root" && n.current))
      assert.ok(view.tree.some((n) => n.id === "ses_fork" && n.forkSessionID === "ses_root"))

      const viaTool = await b.tools.nightmare_fork_view.execute({}, ctx)
      assert.equal(viaTool.sessionID, "ses_root")
      assert.equal(viaTool.tree.length, view.tree.length)

      const missing = await b.rpcHandlers["fork.view"]({})
      assert.equal(missing.ok, false)
    })
  } finally {
    if (prev.config === undefined) delete process.env.NIGHTMARE_CONFIG
    else process.env.NIGHTMARE_CONFIG = prev.config
    if (prev.state === undefined) delete process.env.NIGHTMARE_SESSION_STATE
    else process.env.NIGHTMARE_SESSION_STATE = prev.state
    if (prev.confirm === undefined) delete process.env.NIGHTMARE_FORK_CONFIRM
    else process.env.NIGHTMARE_FORK_CONFIRM = prev.confirm
    await new Promise((resolve) => setTimeout(resolve, 50))
    for (const dir of [OUT, OUT_INDEX]) {
      try {
        unlinkDirLink(path.join(dir, "node_modules"))
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        /* best-effort */
      }
    }
    try {
      fs.rmSync(configPath, { force: true })
      fs.rmSync(statePath, { force: true })
    } catch {
      /* best-effort */
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err))
  process.exitCode = 1
})
