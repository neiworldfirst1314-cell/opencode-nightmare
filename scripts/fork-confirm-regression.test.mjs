#!/usr/bin/env node
// fork-confirm-regression.test.mjs — "fork only after the user said yes".
//
// What this pins down:
//  1. forkConfirm defaults to ON; `NIGHTMARE_FORK_CONFIRM=0/false/no/off` and
//     `"forkConfirm": false` turn it off (env wins over the file, explicit
//     loadConfig args win over both — same precedence as the other keys).
//  2. session.created with confirmation ON creates a boolean form and does NOT
//     fork; only `form.replied` with `answer.fork === true` from the owning
//     session forks.
//  3. Decline / cancel / mismatched session / junk answer → no fork.
//  4. No host form API, create() throwing, or an empty form id → never a silent
//     fork: the session is marked "prompted" (in-band ask) and no run is built.
//  5. Manual paths: `nightmare_run start` refuses without `confirm: true` while
//     forkConfirm is on, and still works when confirmation is off.
//  6. Pending state is capped (LRU 50) and fully cleared per session.
//
// Run: node scripts/fork-confirm-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-fork-confirm-test")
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
  const roots = ["src/fork-confirm.ts", "src/agents/pipeline.ts"].map((f) => path.join(REPO, f))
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

async function main() {
  compile()
  const fc = await load("fork-confirm.js")
  const pipeline = await load("agents/pipeline.js")

  const {
    createForkConfirmTracker,
    resolveForkConfirm,
    forkAnswerIsYes,
    requestForkConfirmation,
    applyForkConfirmReply,
    applyForkConfirmCancel,
    pendingForkForms,
    takeForkForm,
    forgetForkConfirm,
    hasForkConfirmFallback,
    takeForkConfirmFallback,
    rememberForkForm,
    markForkConfirmFallback,
    requireForkConfirm,
    forkConfirmFormID,
    isFormAlreadyExistsError,
    FORK_CONFIRM_FALLBACK_PROMPT,
  } = fc

  const okForm = () => {
    const created = []
    return {
      created,
      create: async (input) => {
        created.push(input)
        return { id: input.id }
      },
    }
  }
  const FID = (sid) => forkConfirmFormID(sid)

  const baseRequest = (tracker, overrides = {}) => ({
    sessionID: "ses_fork_confirm",
    forkConfirm: true,
    autoRun: true,
    disabled: false,
    hasRun: false,
    tracker,
    form: null,
    begin: () => true,
    ...overrides,
  })

  await test("forkConfirm defaults on; junk file value stays on", () => {
    assert.equal(resolveForkConfirm(undefined), true)
    assert.equal(resolveForkConfirm(undefined, ""), true)
    assert.equal(resolveForkConfirm(true), true)
    // "false" as a string is junk, not consent to disable: ask-first wins.
    assert.equal(resolveForkConfirm("false"), true)
    assert.equal(resolveForkConfirm(0), true)
  })

  await test("env/config can turn confirmation off (env wins)", () => {
    assert.equal(resolveForkConfirm(undefined, "0"), false)
    assert.equal(resolveForkConfirm(undefined, "false"), false)
    assert.equal(resolveForkConfirm(undefined, "NO"), false)
    assert.equal(resolveForkConfirm(undefined, " off "), false)
    assert.equal(resolveForkConfirm(false), false)
    assert.equal(resolveForkConfirm(undefined, "1"), true)
    assert.equal(resolveForkConfirm(false, "1"), true) // env overrides the file
    assert.equal(resolveForkConfirm(true, "0"), false)
  })

  await test("only a boolean true under `fork` counts as consent", () => {
    assert.equal(forkAnswerIsYes({ fork: true }), true)
    assert.equal(forkAnswerIsYes({ fork: "true" }), false)
    assert.equal(forkAnswerIsYes({ fork: 1 }), false)
    assert.equal(forkAnswerIsYes({}), false)
    assert.equal(forkAnswerIsYes(null), false)
  })

  await test("confirmation on: form created, no fork until the reply says yes", async () => {
    const tracker = createForkConfirmTracker()
    const sid = "ses_fork_confirm"
    const form = okForm()
    let forked = 0
    const req = baseRequest(tracker, { form, begin: () => { forked += 1; return true } })

    const outcome = await requestForkConfirmation(req)
    assert.equal(outcome, "awaiting-confirmation")
    assert.equal(forked, 0, "must not fork before the user answered")
    assert.deepEqual(pendingForkForms(tracker, sid), [FID(sid)])
    assert.equal(form.created.length, 1)
    assert.equal(form.created[0].id, FID(sid), "deterministic form id")
    assert.equal(form.created[0].title.length > 0, true)
    assert.equal(form.created[0].fields[0].key, "fork")
    assert.equal(form.created[0].fields[0].type, "boolean")
    assert.equal(form.created[0].fields[0].default, true)

    const res = applyForkConfirmReply(tracker, FID(sid), sid, { fork: true })
    assert.equal(res.status, "fork")
    assert.equal(res.sessionID, "ses_fork_confirm")
    if (res.status === "fork") forked += 1 // what the event wiring does
    assert.equal(forked, 1)
    assert.deepEqual(pendingForkForms(tracker, "ses_fork_confirm"), [])
  })

  await test("decline / cancel / mismatched session never fork", async () => {
    let forked = 0
    const begin = () => { forked += 1; return true }

    const sid = "ses_fork_confirm"
    const t1 = createForkConfirmTracker()
    await requestForkConfirmation(baseRequest(t1, { form: okForm(), begin }))
    assert.equal(applyForkConfirmReply(t1, FID(sid), sid, { fork: false }).status, "declined")

    const t2 = createForkConfirmTracker()
    await requestForkConfirmation(baseRequest(t2, { form: okForm(), begin }))
    assert.equal(applyForkConfirmCancel(t2, FID(sid), sid).status, "declined")

    const t3 = createForkConfirmTracker()
    await requestForkConfirmation(baseRequest(t3, { form: okForm(), begin }))
    // Reply from a different session: the mapping is dropped, nothing forks.
    assert.equal(applyForkConfirmReply(t3, FID(sid), "ses_other", { fork: true }).status, "unknown")
    assert.deepEqual(pendingForkForms(t3, sid), [])

    // Unknown form id (never created / already consumed) → no fork.
    assert.equal(applyForkConfirmReply(t3, "frm_fork_unknown", sid, { fork: true }).status, "unknown")

    assert.equal(forked, 0)
  })

  await test("no form API → prompted in-band, never a silent fork", async () => {
    const tracker = createForkConfirmTracker()
    let forked = 0
    const outcome = await requestForkConfirmation(
      baseRequest(tracker, { form: null, begin: () => { forked += 1; return true } }),
    )
    assert.equal(outcome, "prompted")
    assert.equal(forked, 0)
    assert.equal(hasForkConfirmFallback(tracker, "ses_fork_confirm"), true)
    assert.match(FORK_CONFIRM_FALLBACK_PROMPT, /先向用户确认/)
    assert.match(FORK_CONFIRM_FALLBACK_PROMPT, /confirm: true/)
    // One-shot: consumed exactly once.
    assert.equal(takeForkConfirmFallback(tracker, "ses_fork_confirm"), true)
    assert.equal(takeForkConfirmFallback(tracker, "ses_fork_confirm"), false)
  })

  await test("form id is deterministic per session (the host is the cross-instance lock)", () => {
    assert.match(FID("ses_fork_confirm"), /^frm_/)
    assert.equal(FID("ses_fork_confirm"), FID("ses_fork_confirm"))
    assert.notEqual(FID("ses_a"), FID("ses_b"))
    assert.equal(FID(""), "frm_fork_default")
    assert.equal(isFormAlreadyExistsError({ _tag: "ConflictError", message: "Form already exists" }), true)
    assert.equal(isFormAlreadyExistsError({ status: 409 }), true)
    assert.equal(isFormAlreadyExistsError(new Error("Form already exists: frm_x")), true)
    assert.equal(isFormAlreadyExistsError(new Error("host refused")), false)
    assert.equal(isFormAlreadyExistsError(null), false)
  })

  await test("a duplicate id from a second instance waits instead of retrying/falling back", async () => {
    const sid = "ses_fork_confirm"
    const t1 = createForkConfirmTracker()
    const t2 = createForkConfirmTracker()
    let forked = 0
    const begin = () => { forked += 1; return true }

    assert.equal(
      await requestForkConfirmation(baseRequest(t1, { form: okForm(), begin })),
      "awaiting-confirmation",
    )
    const loserForm = {
      create: async () => {
        throw Object.assign(new Error("Form already exists: " + FID(sid)), { _tag: "ConflictError" })
      },
    }
    assert.equal(
      await requestForkConfirmation(baseRequest(t2, { form: loserForm, begin })),
      "awaiting-confirmation",
    )
    assert.equal(hasForkConfirmFallback(t2, sid), false, "a conflict is not a host failure")
    assert.deepEqual(pendingForkForms(t2, sid), [FID(sid)])
    assert.equal(forked, 0)
    // Both instances can resolve the same host reply.
    assert.equal(applyForkConfirmReply(t1, FID(sid), sid, { fork: true }).status, "fork")
    assert.equal(applyForkConfirmReply(t2, FID(sid), sid, { fork: true }).status, "fork")
  })

  await test("form.create throws (non-conflict) → prompted, no fork", async () => {
    const tracker = createForkConfirmTracker()
    let forked = 0
    const begin = () => { forked += 1; return true }

    const throwing = await requestForkConfirmation(
      baseRequest(tracker, { form: { create: async () => { throw new Error("host refused") } }, begin }),
    )
    assert.equal(throwing, "prompted")
    assert.equal(hasForkConfirmFallback(tracker, "ses_fork_confirm"), true)

    // An empty return still means "the host created it under our id".
    const t2 = createForkConfirmTracker()
    const empty = await requestForkConfirmation(
      baseRequest(t2, { sessionID: "ses_empty_id", form: { create: async () => ({}) }, begin }),
    )
    assert.equal(empty, "awaiting-confirmation")
    assert.equal(hasForkConfirmFallback(t2, "ses_empty_id"), false)
    assert.deepEqual(pendingForkForms(t2, "ses_empty_id"), [FID("ses_empty_id")])
    assert.equal(forked, 0)
  })

  await test("confirmation off keeps the old silent fork (no form touched)", async () => {
    const tracker = createForkConfirmTracker()
    let forked = 0
    const outcome = await requestForkConfirmation(
      baseRequest(tracker, {
        forkConfirm: false,
        form: { create: async () => { throw new Error("must not be called") } },
        begin: () => { forked += 1; return true },
      }),
    )
    assert.equal(outcome, "forked")
    assert.equal(forked, 1)
    assert.deepEqual(pendingForkForms(tracker, "ses_fork_confirm"), [])
  })

  await test("autoRun off / disabled / existing run → skipped", async () => {
    const tracker = createForkConfirmTracker()
    let forked = 0
    const begin = () => { forked += 1; return true }
    assert.equal(await requestForkConfirmation(baseRequest(tracker, { autoRun: false, begin })), "skipped")
    assert.equal(await requestForkConfirmation(baseRequest(tracker, { disabled: true, begin })), "skipped")
    assert.equal(await requestForkConfirmation(baseRequest(tracker, { hasRun: true, begin })), "skipped")
    assert.equal(forked, 0)
  })

  await test("concurrent creates share a pending form and an early reply is not lost or replayed", async () => {
    const tracker = createForkConfirmTracker()
    const form = okForm()
    const req = baseRequest(tracker, { form })
    const first = requestForkConfirmation(req)
    const second = requestForkConfirmation(req)
    const reply = () => applyForkConfirmReply(tracker, FID(req.sessionID), req.sessionID, { fork: true })
    const early = reply()
    await Promise.all([first, second])
    assert.equal(form.created.length, 1)
    assert.equal(early.status, "fork")
    assert.equal(reply().status, "unknown")
  })

  await test("late form failure after reset cannot rearm the fallback", async () => {
    const tracker = createForkConfirmTracker()
    const req = baseRequest(tracker, { form: { create: async () => { throw new Error("offline") } } })
    const pending = requestForkConfirmation(req)
    forgetForkConfirm(tracker, req.sessionID)
    await pending
    assert.equal(hasForkConfirmFallback(tracker, req.sessionID), false)
  })

  await test("a second session.created does not create a second form", async () => {
    const tracker = createForkConfirmTracker()
    const form = okForm()
    await requestForkConfirmation(baseRequest(tracker, { form }))
    const again = await requestForkConfirmation(baseRequest(tracker, { form }))
    assert.equal(again, "awaiting-confirmation")
    assert.equal(form.created.length, 1)
  })

  await test("pending state is capped at 50 and cleared per session", () => {
    const tracker = createForkConfirmTracker()
    for (let i = 0; i < 60; i += 1) rememberForkForm(tracker, `form_${i}`, `ses_${i}`)
    assert.equal(tracker.forms.size, 50)
    assert.equal(takeForkForm(tracker, "form_0"), null) // oldest evicted
    assert.equal(takeForkForm(tracker, "form_59"), "ses_59")

    rememberForkForm(tracker, "form_keep", "ses_target")
    markForkConfirmFallback(tracker, "ses_target")
    const dropped = forgetForkConfirm(tracker, "ses_target")
    assert.deepEqual(dropped, { formIDs: ["form_keep"], fallback: true })
    assert.equal(tracker.forms.has("form_keep"), false)
    assert.equal(tracker.fallback.has("ses_target"), false)
  })

  await test("requireForkConfirm refuses only when confirmation is on and unconfirmed", () => {
    assert.throws(() => requireForkConfirm(true, undefined, "nightmare_run start"), /需要用户确认/)
    assert.throws(() => requireForkConfirm(true, false, "nightmare_todo_fork"), /需要用户确认/)
    assert.throws(() => requireForkConfirm(true, "true", "nightmare_run start"), /需要用户确认/)
    assert.doesNotThrow(() => requireForkConfirm(true, true, "nightmare_run start"))
    assert.doesNotThrow(() => requireForkConfirm(false, undefined, "nightmare_run start"))
  })

  await test("nightmare_run start: refused without confirm, accepted with confirm", async () => {
    const makeTool = (forkConfirm) =>
      pipeline.createRunNightmareTool({
        fork: (sid) => pipeline.forkSession(sid, { tokens: 0, usd: 0, compacts: 0 }, [], "{}"),
        probe: () => ({ verdict: "ok", used: 0 }),
        todos: () => null,
        getRun: () => null,
        forkConfirm,
      })
    const ctx = { sessionID: "ses_gate" }

    const gated = makeTool(() => true)
    await assert.rejects(
      gated.execute({ op: "start" }, ctx),
      (err) => /需要用户确认/.test(err.message) && /confirm: true/.test(err.message),
    )

    const started = await gated.execute({ op: "start", confirm: true }, ctx)
    assert.equal(started.run.stage, "forked")
    assert.equal(started.run.sessionID, "ses_gate")
    assert.match(started.acceptPrompt, new RegExp(`\\[run:${started.run.runID}\\]`))

    // Confirmation off → the legacy call (no confirm arg) still works.
    const legacy = makeTool(() => false)
    const open = await legacy.execute({ op: "start" }, ctx)
    assert.equal(open.run.stage, "forked")

    // A tool built without the dep (older callers) has no gate.
    const noDep = pipeline.createRunNightmareTool({
      fork: (sid) => pipeline.forkSession(sid, { tokens: 0, usd: 0, compacts: 0 }, [], "{}"),
      probe: () => ({ verdict: "ok", used: 0 }),
    })
    const bare = await noDep.execute({ op: "start" }, ctx)
    assert.equal(bare.run.stage, "forked")
  })

  await indexWiring(fc.forkConfirmFormID)

  console.log(`\n${passed} passed, ${failed} failed`)
  try {
    unlinkDirLink(path.join(OUT, "node_modules"))
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    /* best-effort */
  }
  if (failed > 0) process.exitCode = 1
}

/**
 * End-to-end wiring of src/index.ts (buildNightmare + the exposed fork-confirm
 * entry points). The host form is a stub: this cannot verify TUI rendering,
 * only that no run is created before a matching `fork: true` reply.
 */
async function indexWiring(forkConfirmFormID) {
  const FID = forkConfirmFormID
  const OUT_INDEX = path.join(os.tmpdir(), "opencode", "nightmare-fork-confirm-index-test")
  const index = await (async () => {
    unlinkDirLink(path.join(OUT_INDEX, "node_modules"))
    fs.rmSync(OUT_INDEX, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    fs.mkdirSync(OUT_INDEX, { recursive: true })
    linkNodeModules(path.join(REPO, "node_modules"), path.join(OUT_INDEX, "node_modules"))
    const options = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      outDir: OUT_INDEX,
      rootDir: path.join(REPO, "src"),
      strict: true,
      skipLibCheck: true,
      types: ["node"],
      esModuleInterop: true,
      noEmit: false,
    }
    const program = ts.createProgram([path.join(REPO, "src/index.ts")], options)
    const diagnostics = ts.getPreEmitDiagnostics(program)
    if (diagnostics.length > 0) {
      for (const d of diagnostics.slice(0, 10)) {
        console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"))
      }
      throw new Error(`index typecheck failed with ${diagnostics.length} diagnostic(s)`)
    }
    if (program.emit().emitSkipped) throw new Error("index emit skipped")
    return import(pathToFileURL(path.join(OUT_INDEX, "index.js")).href)
  })()

  const prev = {
    config: process.env.NIGHTMARE_CONFIG,
    state: process.env.NIGHTMARE_SESSION_STATE,
    confirm: process.env.NIGHTMARE_FORK_CONFIRM,
  }
  // Keep config/state OUTSIDE the repo and inside os.tmpdir() (TMPDIR=$HOME/tmp).
  const workDir = path.join(os.tmpdir(), "opencode")
  const configPath = path.join(workDir, `nightmare-fork-confirm-${process.pid}.json`)
  const statePath = path.join(workDir, `nightmare-fork-confirm-${process.pid}.state.json`)
  fs.mkdirSync(workDir, { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify({ disabledTools: [] }))
  process.env.NIGHTMARE_CONFIG = configPath
  process.env.NIGHTMARE_SESSION_STATE = statePath
  delete process.env.NIGHTMARE_FORK_CONFIRM

  const makeHost = (forms) => ({
    session: {
      generate: async () => ({ text: "{}" }),
      context: async () => [],
      hook: async () => {},
      ...(forms
        ? {
            form: {
              create: async (input) => {
                forms.calls.push(input)
                return { id: input.id }
              },
              cancel: async (input) => forms.cancelled.push(input),
            },
          }
        : {}),
    },
    tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
    event: { subscribe: async function* () {} },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  })
  const newForms = (ids) => ({ calls: [], cancelled: [], ids: [...ids] })
  const build = (forms) => index.buildNightmare(makeHost(forms), path.join(workDir, "inst"))
  const statusOf = async (built, sid) => built.tools.nightmare_session_control.execute({ op: "status" }, { sessionID: sid })

  try {
    await test("index: session.created asks first, only a matching yes creates the run", async () => {
      const forms = newForms([])
      const built = await build(forms)
      const sid = "ses_it_confirm_yes"

      assert.equal(await built.requestAutoRunFork(sid), "awaiting-confirmation")
      assert.equal((await statusOf(built, sid)).run, null, "no run before consent")
      assert.equal(forms.calls.length, 1)
      assert.equal(forms.calls[0].sessionID, sid)
      assert.equal(forms.calls[0].id, FID(sid))
      assert.equal(forms.calls[0].fields[0].key, "fork")

      assert.equal(built.resolveForkFormReply(FID(sid), sid, { fork: true }), "fork")
      const run = (await statusOf(built, sid)).run
      assert.equal(run.stage, "forked")
      assert.match(built.takeAutoRunPrompt(sid), /run:/)

      // Replayed event: the mapping is gone, nothing forks twice.
      assert.equal(built.resolveForkFormReply(FID(sid), sid, { fork: true }), "unknown")
    })

    await test("index: a 'no' reply / cancellation / other session creates no run", async () => {
      const forms = newForms([])
      const built = await build(forms)

      await built.requestAutoRunFork("ses_it_no")
      assert.equal(built.resolveForkFormReply(FID("ses_it_no"), "ses_it_no", { fork: false }), "declined")
      assert.equal((await statusOf(built, "ses_it_no")).run, null)
      assert.equal(built.takeAutoRunPrompt("ses_it_no"), null)

      await built.requestAutoRunFork("ses_it_cancel")
      assert.equal(built.resolveForkFormCancel(FID("ses_it_cancel"), "ses_it_cancel"), "declined")
      assert.equal((await statusOf(built, "ses_it_cancel")).run, null)

      await built.requestAutoRunFork("ses_it_other")
      assert.equal(built.resolveForkFormReply(FID("ses_it_other"), "ses_elsewhere", { fork: true }), "unknown")
      assert.equal((await statusOf(built, "ses_it_other")).run, null)
      assert.equal((await statusOf(built, "ses_elsewhere")).run, null)
    })

    await test("index: host without a form API prompts in-band, never forks silently", async () => {
      const built = await build(null)
      const sid = "ses_it_noform"
      assert.equal(await built.requestAutoRunFork(sid), "prompted")
      assert.equal((await statusOf(built, sid)).run, null)
      const prompt = built.takeAutoRunPrompt(sid)
      assert.match(prompt, /先向用户确认/)
      assert.equal(built.takeAutoRunPrompt(sid), null, "one-shot instruction")

      // A confirmed manual start supersedes the in-band ask: the next injection
      // is the accept prompt, not a stale "do not fork" instruction.
      const sid2 = "ses_it_noform_start"
      assert.equal(await built.requestAutoRunFork(sid2), "prompted")
      await built.tools.nightmare_run.execute({ op: "start", confirm: true }, { sessionID: sid2 })
      built.rearmAutoRunPrompt(sid2) // what the prompt hook does on the next user message
      const intake = built.takeAutoRunPrompt(sid2)
      assert.match(intake, /run:/)
      assert.doesNotMatch(intake, /不要自行 fork/)
      assert.equal(built.takeAutoRunPrompt(sid2), null)
    })

    await test("index: disable drops a pending form; reply after re-enable does nothing", async () => {
      const forms = newForms([])
      const built = await build(forms)
      const sid = "ses_it_disabled"

      await built.requestAutoRunFork(sid)
      await built.tools.nightmare_session_control.execute({ op: "disable" }, { sessionID: sid })
      assert.equal(built.resolveForkFormReply(FID(sid), sid, { fork: true }), "unknown")
      await built.tools.nightmare_session_control.execute({ op: "enable" }, { sessionID: sid })
      assert.equal((await statusOf(built, sid)).run, null)
      // Best-effort host cancel was attempted for the dropped form.
      assert.equal(forms.cancelled.length, 1)
      assert.equal(forms.cancelled[0].formID, FID(sid))
    })

    await test("index: nightmare_todo_fork needs confirm:true while forkConfirm is on", async () => {
      const built = await build(newForms([]))
      const ctx = { sessionID: "ses_it_todo_fork" }
      await assert.rejects(
        built.tools.nightmare_todo_fork.execute({}, ctx),
        (err) => /需要用户确认/.test(err.message),
      )
      const forked = await built.tools.nightmare_todo_fork.execute({ confirm: true }, ctx)
      assert.equal(forked.sessionID, "ses_it_todo_fork")
    })

    await test("index: a manual snapshot supersedes a pending form and its late reply", async () => {
      const forms = newForms([])
      const built = await build(forms)
      const sid = "ses_it_manual_snapshot"
      await built.requestAutoRunFork(sid)
      await built.tools.nightmare_todo_fork.execute({ confirm: true }, { sessionID: sid })
      assert.equal(built.resolveForkFormReply(FID(sid), sid, { fork: true }), "unknown")
      assert.equal((await statusOf(built, sid)).run, null)
      assert.equal(forms.cancelled.length, 1)
    })

    await test("index: NIGHTMARE_FORK_CONFIRM=0 restores the silent fork", async () => {
      process.env.NIGHTMARE_FORK_CONFIRM = "0"
      try {
        const forms = newForms(["unused"])
        const built = await build(forms)
        const sid = "ses_it_env_off"
        assert.equal(await built.requestAutoRunFork(sid), "forked")
        assert.equal((await statusOf(built, sid)).run.stage, "forked")
        assert.equal(forms.calls.length, 0, "confirmation off must not create a form")
      } finally {
        delete process.env.NIGHTMARE_FORK_CONFIRM
      }
    })
  } finally {
    if (prev.config === undefined) delete process.env.NIGHTMARE_CONFIG
    else process.env.NIGHTMARE_CONFIG = prev.config
    if (prev.state === undefined) delete process.env.NIGHTMARE_SESSION_STATE
    else process.env.NIGHTMARE_SESSION_STATE = prev.state
    if (prev.confirm === undefined) delete process.env.NIGHTMARE_FORK_CONFIRM
    else process.env.NIGHTMARE_FORK_CONFIRM = prev.confirm
    // buildNightmare persists a config patch in the background (persona seed):
    // let those writes settle before deleting the temp files.
    await new Promise((resolve) => setTimeout(resolve, 50))
    try {
      unlinkDirLink(path.join(OUT_INDEX, "node_modules"))
      fs.rmSync(OUT_INDEX, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      fs.rmSync(configPath, { force: true })
      fs.rmSync(statePath, { force: true })
    } catch {
      /* best-effort */
    }
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err))
  process.exitCode = 1
})
// Build output lives under os.tmpdir() (TMPDIR=$HOME/tmp when run per docs)
// and is removed above; nothing is written inside the repo.
