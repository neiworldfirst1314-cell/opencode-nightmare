#!/usr/bin/env node
// fork-regression.test.mjs — fork/rollback round-trip for the session todo
// snapshot (src/index.ts capture points + src/agents/pipeline.ts purity).
//
// What this pins down:
//  1. nightmare_todo_create forks the PRE-create state: rolling back right
//     after create restores the (empty) list that existed before the task.
//  2. nightmare_todo_fork snapshots the CURRENT list; add/status changes made
//     after it are undone by nightmare_todo_rollback (including done flags).
//  3. Rolling back without a fork is honest: restored:false, no invention.
//  4. The rollback plan never claims to rewind usage counters (they only move
//     forward); the note says the delta is discarded by declaration.
//
// Run: node scripts/fork-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-fork-test")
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

function compile() {
  unlinkDirLink(path.join(OUT, "node_modules"))
  fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(OUT, { recursive: true })
  linkNodeModules(path.join(REPO, "node_modules"), path.join(OUT, "node_modules"))
  const roots = ["src/index.ts", "src/settings-rpc.ts", "src/usage.ts", "src/budget.ts"].map((f) =>
    path.join(REPO, f),
  )
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    outDir: OUT,
    rootDir: path.join(REPO, "src"),
    strict: true,
    skipLibCheck: true,
    types: ["node"],
    esModuleInterop: true,
    noEmit: false,
  }
  const program = ts.createProgram(roots, options)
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

const load = (rel) => import(pathToFileURL(path.join(OUT, rel)).href)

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

const host = {
  session: {
    generate: async () => ({ text: "{}" }),
    context: async () => [],
    hook: async () => {},
  },
  tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
  event: { subscribe: async function* () {} },
  rpc: { register: async () => ({ dispose: async () => {} }) },
}

function build(index, name) {
  return index.buildNightmare(host, path.join(os.tmpdir(), "opencode", `nightmare-fork-${name}`))
}

const titles = (res) => res.items.map((i) => `${i.title}:${i.status}`)

async function main() {
  const configPath = path.join(os.tmpdir(), "opencode", "nightmare-fork-config.json")
  const statePath = path.join(os.tmpdir(), "opencode", "nightmare-fork-state.json")
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify({ disabledTools: [] }))
  process.env.NIGHTMARE_CONFIG = configPath
  process.env.NIGHTMARE_SESSION_STATE = statePath

  try {
    compile()
    const index = await load("index.js")

    await test("create forks the PRE-create state: rollback empties the list", async () => {
      const b = await build(index, "create")
      const ctx = { sessionID: "ses_fork_create" }
      // forkConfirm defaults on: the implicit pre-create snapshot needs the
      // user's agreement, expressed here as confirm:true.
      const created = await b.tools.nightmare_todo_create.execute(
        { objective: "重构", items: ["a", "b", "c"], confirm: true },
        ctx,
      )
      assert.equal(created.forked, true)
      assert.ok(created.forkNote.includes("已备份"), created.forkNote)
      const view = await b.tools.nightmare_fork_view.execute({}, ctx)
      assert.equal(view.fork.todoTotal, 0, "snapshot must show the pre-create list, not the new items")

      const before = await b.tools.nightmare_todo_list.execute({}, ctx)
      assert.deepEqual(titles(before), ["a:pending", "b:pending", "c:pending"])

      const back = await b.tools.nightmare_todo_rollback.execute({}, ctx)
      assert.equal(back.restored, true) // the pre-create state (no list) wins
      assert.match(back.note, /removed/, back.note)

      const after = await b.tools.nightmare_todo_list.execute({}, ctx)
      assert.equal(after.items.length, 0, `expected empty list, got ${JSON.stringify(titles(after))}`)
    })

    await test("todo_fork snapshots the current list and undoes later edits", async () => {
      const b = await build(index, "edits")
      const ctx = { sessionID: "ses_fork_edits" }
      await b.tools.nightmare_todo_create.execute({ objective: "改页面", items: ["a", "b"] }, ctx)

      // Mark "a" done, then snapshot the CURRENT state explicitly.
      const items = (await b.tools.nightmare_todo_list.execute({}, ctx)).items
      const aId = items.find((i) => i.title === "a").id
      await b.tools.nightmare_todo_status.execute({ id: aId, status: "doing" }, ctx)
      await b.tools.nightmare_todo_status.execute({ id: aId, status: "done", evidence: "wired" }, ctx)

      // forkConfirm defaults on: the tool needs the user-confirmed `confirm: true`.
      const fork = await b.tools.nightmare_todo_fork.execute({ confirm: true }, ctx)
      assert.equal(fork.sessionID, "ses_fork_edits")
      assert.deepEqual(fork.todos.map((t) => `${t.title}:${t.done}`), ["a:true", "b:false"])

      // Mutate after the fork: add one, and reset "a" to pending.
      await b.tools.nightmare_todo_add.execute({ title: "d" }, ctx)
      const bId = items.find((i) => i.title === "b").id
      await b.tools.nightmare_todo_status.execute({ id: bId, status: "doing" }, ctx)
      assert.deepEqual(titles(await b.tools.nightmare_todo_list.execute({}, ctx)), [
        "a:done",
        "b:doing",
        "d:pending",
      ])

      const back = await b.tools.nightmare_todo_rollback.execute({}, ctx)
      assert.equal(back.restored, true)
      assert.ok(back.plan.usageNote.includes("只增不减"), back.plan.usageNote)

      // "d" is gone and "a" is done again — the snapshot wins.
      assert.deepEqual(titles(await b.tools.nightmare_todo_list.execute({}, ctx)), [
        "a:done",
        "b:pending",
      ])
    })

    await test("rollback without a fork is honest, not invented", async () => {
      const b = await build(index, "nofork")
      const res = await b.tools.nightmare_todo_rollback.execute({}, { sessionID: "ses_no_fork" })
      assert.equal(res.restored, false)
      assert.equal(res.plan, null)
      assert.match(res.note, /no fork for session/)
    })

    await test("two forks: the newest one wins", async () => {
      const b = await build(index, "twice")
      const ctx = { sessionID: "ses_fork_twice" }
      await b.tools.nightmare_todo_create.execute({ objective: "x", items: ["a"] }, ctx)

      await b.tools.nightmare_todo_add.execute({ title: "b" }, ctx)
      await b.tools.nightmare_todo_fork.execute({ confirm: true }, ctx) // snapshot: a,b

      await b.tools.nightmare_todo_add.execute({ title: "c" }, ctx)
      await b.tools.nightmare_todo_fork.execute({ confirm: true }, ctx) // snapshot: a,b,c

      await b.tools.nightmare_todo_add.execute({ title: "d" }, ctx)
      await b.tools.nightmare_todo_rollback.execute({}, ctx)

      assert.deepEqual(titles(await b.tools.nightmare_todo_list.execute({}, ctx)), [
        "a:pending",
        "b:pending",
        "c:pending",
      ])
    })
  } finally {
    delete process.env.NIGHTMARE_CONFIG
    delete process.env.NIGHTMARE_SESSION_STATE
    try {
      fs.rmSync(configPath, { force: true })
      fs.rmSync(statePath, { force: true })
    } catch {
      /* best-effort */
    }
    try {
      unlinkDirLink(path.join(OUT, "node_modules"))
      fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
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
