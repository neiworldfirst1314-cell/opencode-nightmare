#!/usr/bin/env node
// run-ledger-regression.test.mjs — regression for the /run_nightmare session ledger.
//
// The bug this pins down (reproduced in a real session):
//   `nightmare_run` start/accept return a RunRecord object, but compare/report/
//   resume required the caller to echo that whole object back. The auto-assess
//   message tells the model to "call nightmare_run compare with { match, gaps[] }"
//   — exactly the call that used to fail with "invalid RunRecord". The ledger is
//   already keyed by sessionID (runBySession), so ops must fall back to it.
//
// Scenarios:
//   1. start → todo_create → accept(run omitted) → done → compare(run omitted)
//      reaches pass=true. This is the documented flow, no object echo required.
//   2. a non-forked run is invalidated by a new todo list (no stale verdicts).
//   3. a runID that contradicts the session ledger is refused (no cross-run mix).
//
// Run: node scripts/run-ledger-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-run-ledger-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

// ---------------------------------------------------------------- harness

// Windows: `fs.symlinkSync(..., "dir")` needs Developer Mode/admin. Junctions
// need no extra privilege, so prefer one there and retry the other type on a
// privilege error. node_modules is never copied (too large), so a double
// failure carries an actionable message instead.
const LINK_PRIVILEGE_CODES = new Set(["EPERM", "EACCES", "UNKNOWN"])

function linkNodeModules(src, dest) {
  const preferred = process.platform === "win32" ? "junction" : "dir"
  const fallback = preferred === "junction" ? "dir" : "junction"
  try {
    fs.symlinkSync(src, dest, preferred)
  } catch (first) {
    if (!LINK_PRIVILEGE_CODES.has(first && first.code)) throw first
    try {
      fs.symlinkSync(src, dest, fallback)
    } catch (second) {
      const err = new Error(
        `cannot link node_modules: ${dest} -> ${src}\n` +
          `  ${preferred}: ${first.code || first.message}\n` +
          `  ${fallback}: ${second.code || second.message}\n` +
          "  Windows: enable Developer Mode (Settings > System > For developers), " +
          "run as admin, or use WSL. node_modules is not copied (too large).",
      )
      err.cause = second
      throw err
    }
  }
}

/** Remove a link without ever walking into its target (a junction to the repo
 *  must not be recursed), so the following rm can safely clear OUT. */
function unlinkDirLink(link) {
  let st
  try {
    st = fs.lstatSync(link)
  } catch {
    return // nothing there
  }
  if (!st.isSymbolicLink()) return // real dir: recursive rm owns it
  try {
    fs.unlinkSync(link)
  } catch (e) {
    if (process.platform !== "win32") throw e
    fs.rmdirSync(link) // junction / dir symlink: removes the link, not the target
  }
}

function resetOut(dir) {
  unlinkDirLink(path.join(dir, "node_modules"))
  // maxRetries/retryDelay absorb transient Windows locks from an earlier run.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(dir, { recursive: true })
}

function compile() {
  resetOut(OUT)
  linkNodeModules(path.join(REPO, "node_modules"), path.join(OUT, "node_modules"))
  const roots = [path.join(REPO, "src/index.ts")]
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
    jsx: ts.JsxEmit.ReactJSX,
    jsxImportSource: "@opentui/solid",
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
  if (program.emit().emitSkipped) throw new Error("emit skipped")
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

async function main() {
  compile()
  const index = await load("index.js")

  const configPath = path.join(os.tmpdir(), "opencode", `nightmare-run-ledger-${process.pid}.json`)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      budget: { soft: { limit: 10_000_000, unit: "tokens" }, hard: { limit: 10_000_000, unit: "tokens" } },
    }),
  )
  process.env.NIGHTMARE_CONFIG = configPath
  process.env.NIGHTMARE_SESSION_STATE = `${configPath}.state`

  const host = {
    session: { generate: async () => ({ text: "{}" }), context: async () => [] },
    tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
    event: { subscribe: async function* () {} },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  }
  const built = await index.buildNightmare(host, path.join(os.tmpdir(), "opencode", "nightmare-run-ledger-inst"))
  const ctx = (sid) => ({ sessionID: sid, directory: path.join(os.tmpdir(), "opencode", "nightmare-run-ledger-repo") })
  const run = (sid, args) => built.tools.nightmare_run.execute(args, ctx(sid))
  const todoCreate = (sid, objective, items) =>
    built.tools.nightmare_todo_create.execute({ objective, items }, ctx(sid))
  const todoSet = (sid, id, status, evidence) =>
    built.tools.nightmare_todo_status.execute({ id, status, evidence }, ctx(sid))
  const todoClose = (sid) => built.tools.nightmare_todo_close.execute({}, ctx(sid))

  async function clearedRun(sid) {
    const { run: started } = await run(sid, { op: "start", confirm: true })
    const todoObjective = `[run:${started.runID}] regression`
    const { list } = await todoCreate(sid, todoObjective, ["test"])
    const { run: working } = await run(sid, { op: "accept", requirement: "test", expectedOutcome: "pass", todoObjective })
    const id = list.items[0].id
    await todoSet(sid, id, "doing")
    await todoSet(sid, id, "done", "checked")
    return { working }
  }

  await test("compare respects the live per-session zero rework limit", async () => {
    const sid = "ses_zero_rework"
    await clearedRun(sid)
    const changed = await built.rpcHandlers["settings.set"]({ sessionID: sid, scope: "session", maxFixRounds: 0 })
    assert.equal(changed.ok, true)
    const out = await run(sid, { op: "compare", match: false, gaps: ["unfinished"] })
    assert.equal(out.run.stage, "stopped")
    assert.equal(out.run.rounds, 0)
  })

  await test("echoing an earlier stage cannot reopen a completed run", async () => {
    const sid = "ses_old_echo"
    const { working } = await clearedRun(sid)
    await run(sid, { op: "compare", match: true })
    await assert.rejects(run(sid, { op: "compare", run: working, match: false, gaps: ["old"] }), /stage|working|done/i)
    assert.equal((await run(sid, { op: "report", run: working })).report.pass, true)
  })

  for (const mutation of ["add", "close", "rollback"]) {
    await test(`${mutation} invalidates a terminal verdict even with the full record`, async () => {
      const sid = `ses_terminal_${mutation}`
      await clearedRun(sid)
      const terminal = await run(sid, { op: "compare", match: true })
      if (mutation === "add") await built.tools.nightmare_todo_add.execute({ title: "more" }, ctx(sid))
      if (mutation === "close") await todoClose(sid)
      if (mutation === "rollback") await built.tools.nightmare_todo_rollback.execute({}, ctx(sid))
      await assert.rejects(run(sid, { op: "report", run: terminal.run }), /no run|start first/i)
    })
  }

  await test("documented flow works without echoing the run object", async () => {
    const sid = "ses_run_flow"
    // forkConfirm defaults on: start needs the user-confirmed `confirm: true`.
    const started = await run(sid, { op: "start", confirm: true })
    assert.equal(typeof started.run.runID, "string")
    assert.match(started.acceptPrompt, new RegExp(`\\[run:${started.run.runID}\\]`))

    const objective = `[run:${started.run.runID}] 验证台账回退`
    const created = await todoCreate(sid, objective, ["第一步", "第二步"])
    assert.equal(created.list.items.length, 2)

    // accept WITHOUT run → must resolve the session ledger (this used to throw).
    const accepted = await run(sid, {
      op: "accept",
      requirement: "验证台账回退",
      expectedOutcome: "compare 无需 echo run 对象即可拿到真实判定",
      todoObjective: objective,
    })
    assert.equal(accepted.run.stage, "working")
    assert.equal(accepted.run.runID, started.run.runID)

    for (const item of created.list.items) await todoSet(sid, item.id, "doing")
    for (const item of created.list.items) {
      await todoSet(sid, item.id, "done", "fixture: 已执行")
    }

    // compare WITHOUT run → the exact call the auto-assess message recommends.
    const compared = await run(sid, { op: "compare", match: true, gaps: [] })
    assert.equal(compared.compare.match, true)
    assert.deepEqual(compared.compare.gaps, [])
    assert.equal(compared.decision.pass, true)
    assert.equal(compared.run.stage, "done")

    const report = await run(sid, { op: "report" })
    assert.equal(report.report.pass, true)
    assert.equal(report.report.runID, started.run.runID)
  })

  await test("a new todo list invalidates a finished run (no stale verdict reuse)", async () => {
    const sid = "ses_run_flow"
    // The previous test left a done run + open (cleared) list.
    await todoClose(sid)
    await todoCreate(sid, "[run:unknown] 新任务", ["x"])
    await assert.rejects(run(sid, { op: "compare", match: true, gaps: [] }), /no run|start first|invalid RunRecord/i)

    await todoClose(sid)
    const second = await run(sid, { op: "start", confirm: true })
    const objective = `[run:${second.run.runID}] 第二轮`
    await todoCreate(sid, objective, ["a"])
    const accepted = await run(sid, {
      op: "accept",
      requirement: "第二轮",
      expectedOutcome: "第二轮可验收",
      todoObjective: objective,
    })
    assert.equal(accepted.run.runID, second.run.runID)
  })

  await test("a contradicting runID cannot hijack the session ledger", async () => {
    const sid = "ses_run_hijack"
    // forkConfirm defaults on: start needs the user-confirmed `confirm: true`.
    const started = await run(sid, { op: "start", confirm: true })
    await assert.rejects(
      run(sid, {
        op: "compare",
        run: { runID: "run_other_session", sessionID: sid, stage: "done", fork: {} },
        match: true,
        gaps: [],
      }),
      /does not match the session ledger/i,
    )
    // The ledger is untouched by the refused call.
    const status = await run(sid, { op: "report" }).catch((e) => e.message)
    assert.match(String(status), /terminal stage|current: forked|invalid/i)
    assert.equal(started.run.stage, "forked")
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e))
  process.exit(1)
})
