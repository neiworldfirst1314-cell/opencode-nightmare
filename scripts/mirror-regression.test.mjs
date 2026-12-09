#!/usr/bin/env node
// mirror-regression.test.mjs — focused fixture test for the Mirror lane
// (src/agents/mirror.ts primitives + src/settings-rpc.ts server worker).
//
// What it proves with in-memory fixtures (no OpenCode instance, no network):
//  1. applyMirrorResult({persona}) writes the SHARED global profile (all sessions
//     read the same distilled identity); prefs stay session-scoped.
//  2. applyMirrorResult rejects empty / non-string / over-cap input and is
//     atomic: a valid pref submitted next to an over-limit persona is NOT written.
//  3. runMirrorNow success path: same-session generate → JSON parse →
//     applyMirrorResult(parentSID) → buffer cleared, global persona updated.
//  4. identical evidence is deduped ("no new evidence") and never calls generate
//     a second time.
//  5. invalid model JSON fails without writing and keeps the excerpt buffer.
//  6. no evidence → skipped before generate.
//  7. hard budget exceeded → skipped before generate (checkHard gate).
//  8. singleflight: a second run while generate is in flight returns
//     state "running" and does not start a second generate.
//
// Run: node scripts/mirror-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-mirror-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

function compile() {
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  // Compiled JS lives outside the repo; symlink node_modules so bare imports
  // (@opencode/*) resolve exactly like the real plugin load.
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(OUT, "node_modules"), "dir")
  const roots = ["src/settings-rpc.ts", "src/agents/mirror.ts"].map((f) => path.join(REPO, f))
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    outDir: OUT,
    rootDir: path.join(REPO, "src"),
    strict: true,
    skipLibCheck: true,
    types: ["node"],
    typeRoots: [path.join(REPO, "node_modules", "@types")],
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

// Unique ids per test/process: persona/prefs are module-global, so isolation
// comes from fresh session ids (never from re-importing the modules).
const uid = (tag) => `ses_mirror_${tag}_${process.pid}`

async function main() {
  compile()
  const mirror = await load("agents/mirror.js")
  const prefs = await load("preferences.js")
  const persona = await load("persona.js")
  const usage = await load("usage.js")
  const budget = await load("budget.js")
  const rpc = await load("settings-rpc.js")

  /** Run options: generous hard budget unless a case overrides it. */
  const opts = (hardLimit = 1_000_000) => ({
    hard: { limit: hardLimit, unit: "tokens" },
    mirrorTarget: "both",
  })

  // ---------------------------------------------------------------- 1. global persona
  await test("applyMirrorResult writes the GLOBAL persona (shared across sessions)", () => {
    const sid = uid("persona_a")
    const other = uid("persona_other")
    const out = mirror.applyMirrorResult(sid, { persona: "P" })
    assert.equal(out.sessionID, sid)
    assert.equal(out.persona, "P")
    // No session override was written: both the writing session and any other
    // session read the same global text.
    assert.equal(persona.getPersona(), "P")
    assert.equal(persona.getPersona(sid), "P")
    assert.equal(persona.getPersona(other), "P")
  })

  // ---------------------------------------------------------------- 2. prefs stay per-session
  await test("applyMirrorResult keeps prefs session-scoped (other sessions unaffected)", () => {
    const sid = uid("prefs_a")
    const other = uid("prefs_other")
    const out = mirror.applyMirrorResult(sid, { prefs: { k: "v" } })
    assert.equal(out.sessionID, sid)
    assert.equal(out.prefs.k, "v")
    assert.equal(prefs.getPrefs(sid).k, "v")
    assert.equal(prefs.getPrefs(other).k, undefined, "another session must not see this pref")
    assert.equal(prefs.getPrefs().k, undefined, "global prefs must stay untouched")
  })

  // ---------------------------------------------------------------- 3. atomic rejection
  await test("applyMirrorResult rejects empty input/persona and over-limit atomically", () => {
    const sid = uid("reject_a")
    assert.throws(() => mirror.applyMirrorResult(sid, {}), /nothing to apply/)
    assert.throws(() => mirror.applyMirrorResult(sid, { persona: "" }), /persona must not be empty/)

    const before = persona.getPersona()
    const overLimit = "x".repeat(persona.MAX_PERSONA_CHARS + 1)
    assert.throws(
      () => mirror.applyMirrorResult(sid, { persona: overLimit, prefs: { leak: "no" } }),
      /10k|max 10000/,
    )
    // Atomic pre-validation: the valid pref next to the refused persona was not written.
    assert.equal(prefs.getPrefs(sid).leak, undefined, "atomic: pref must not be written on refusal")
    assert.equal(persona.getPersona(), before, "persona must be unchanged on refusal")
  })

  // ---------------------------------------------------------------- 4. success path
  await test("runMirrorNow success applies to parent, clears buffer, updates global persona", async () => {
    const sid = uid("run_ok")
    const excerpt = "I really like neon lights"
    assert.equal(prefs.recordExcerpt(sid, excerpt), 1)
    let gen = 0
    const host = {
      context: async () => [{ type: "user", text: "I love cyberpunk" }],
      generate: async () => {
        gen += 1
        return { text: '{"persona":"P2","prefs":{"style":"cyber"}}' }
      },
    }
    const res = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(res.ok, true, res.note)
    assert.equal(res.state, "ok")
    assert.equal(gen, 1)
    assert.equal(persona.getPersona(), "P2")
    assert.equal(prefs.getPrefs(sid).style, "cyber")
    assert.equal(prefs.excerptCount(sid), 0, "excerpt buffer must be cleared after a successful apply")
  })

  // ---------------------------------------------------------------- 5. dedupe
  await test("identical evidence is skipped and never calls generate twice", async () => {
    const sid = uid("dedupe")
    const excerpt = "same evidence excerpt"
    prefs.recordExcerpt(sid, excerpt)
    let gen = 0
    const host = {
      context: async () => [{ type: "user", text: "I love cyberpunk" }],
      generate: async () => {
        gen += 1
        return { text: '{"persona":"P2b"}' }
      },
    }
    const first = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(first.ok, true, first.note)
    assert.equal(gen, 1)
    assert.equal(prefs.excerptCount(sid), 0, "successful run cleared the buffer")

    // Re-deliver the identical evidence (the host repeats the same excerpt
    // event), reproducing exactly the digest of the successful run.
    prefs.recordExcerpt(sid, excerpt)
    const second = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(second.ok, false)
    assert.equal(second.state, "skipped")
    assert.match(second.note, /no new evidence/)
    assert.equal(gen, 1, "generate must not run for identical evidence")
  })

  // ---------------------------------------------------------------- 6. invalid JSON
  await test("invalid generate JSON fails, keeps the buffer, writes nothing", async () => {
    const sid = uid("bad_json")
    persona.setPersona("baseline-persona")
    const excerpt = "buffer must survive a failed run"
    prefs.recordExcerpt(sid, excerpt)
    const before = prefs.excerptCount(sid)
    assert.equal(before, 1)
    let gen = 0
    const host = {
      context: async () => [{ type: "user", text: "some user message" }],
      generate: async () => {
        gen += 1
        return { text: "definitely not json" }
      },
    }
    const res = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(res.ok, false)
    assert.equal(res.state, "failed")
    assert.equal(gen, 1)
    assert.equal(prefs.excerptCount(sid), before, "failed run must keep the excerpt buffer")
    assert.equal(persona.getPersona(), "baseline-persona", "failed run must not write")
  })

  // ---------------------------------------------------------------- 7. no evidence
  await test("no evidence means skipped before generate", async () => {
    const sid = uid("no_evidence")
    let gen = 0
    const host = {
      context: async () => [],
      generate: async () => {
        gen += 1
        return { text: '{"persona":"should-not-apply"}' }
      },
    }
    const res = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(res.ok, false)
    assert.equal(res.state, "skipped")
    assert.match(res.note, /no user evidence or excerpts/)
    assert.equal(gen, 0, "generate must not run without evidence")
  })

  // ---------------------------------------------------------------- 8. hard budget gate
  await test("hard budget exceeded skips before generate", async () => {
    const sid = uid("budget")
    usage.recordUsage(sid, 5000, 0)
    // checkHard semantics: 5000 est. tokens >= 100 token hard limit.
    assert.equal(budget.checkHard({ limit: 100, unit: "tokens" }, sid).exceeded, true)
    let gen = 0
    const host = {
      context: async () => [{ type: "user", text: "evidence that must never be sent" }],
      generate: async () => {
        gen += 1
        return { text: '{"persona":"should-not-apply"}' }
      },
    }
    const res = await rpc.runMirrorNow(host, opts(100), sid)
    assert.equal(res.ok, false)
    assert.equal(res.state, "skipped")
    assert.match(res.note, /hard budget exceeded/)
    assert.equal(gen, 0, "generate must not run once the hard budget is spent")
  })

  // ---------------------------------------------------------------- 9. singleflight
  await test("singleflight: concurrent run returns running, generate called once", async () => {
    const sid = uid("inflight")
    let gen = 0
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const host = {
      context: async () => [{ type: "user", text: "I love cyberpunk" }],
      generate: async () => {
        gen += 1
        await gate
        return { text: '{"persona":"P9"}' }
      },
    }
    const p1 = rpc.runMirrorNow(host, opts(), sid)
    // Let the first run pass the (async) context read and enter generate.
    for (let i = 0; i < 20 && gen === 0; i += 1) await Promise.resolve()
    assert.equal(gen, 1, "first run should have reached generate")

    const second = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(second.ok, false)
    assert.equal(second.state, "running")
    assert.match(second.note, /already running/)
    assert.equal(gen, 1, "second call must not start a second generate")

    release()
    const first = await p1
    assert.equal(first.ok, true, first.note)
    assert.equal(gen, 1)
  })

  // ---------------------------------------------------------------- 10. bare repeat vs new excerpt
  await test("bare repeat after success (excerpt buffer cleared) is skipped", async () => {
    const sid = uid("bare_repeat")
    const excerpt = "first excerpt about neon"
    prefs.recordExcerpt(sid, excerpt)
    let gen = 0
    const context = [{ type: "user", text: "I love cyberpunk" }]
    const host = {
      context: async () => context,
      generate: async () => {
        gen += 1
        return { text: `{"persona":"P10-${gen}"}` }
      },
    }

    const first = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(first.ok, true, first.note)
    assert.equal(first.state, "ok")
    assert.equal(gen, 1)
    assert.equal(prefs.excerptCount(sid), 0, "successful run cleared the excerpt buffer")

    // Bare repeat: same user evidence, no new excerpt. The buffer is empty, so
    // the evidence-only hash matches the last applied run → skipped, no generate.
    const repeat = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(repeat.ok, false)
    assert.equal(repeat.state, "skipped")
    assert.match(repeat.note, /no new evidence/)
    assert.equal(gen, 1, "bare repeat must not call generate")

    // A genuinely new excerpt with the same user evidence IS new information →
    // the full digest changes, so the run proceeds.
    prefs.recordExcerpt(sid, "second excerpt about rain")
    const withNew = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(withNew.ok, true, withNew.note)
    assert.equal(withNew.state, "ok")
    assert.equal(gen, 2, "new excerpt must trigger a generate")
    assert.equal(prefs.excerptCount(sid), 0, "buffer cleared again after the second success")
  })

  await test("only real user text is evidence (assistant replies excluded)", async () => {
    const sid = uid("user_only")
    let gen = 0
    let prompt = ""
    const host = {
      context: async () => [
        { type: "user", text: "I like jazz" },
        { type: "assistant", content: [{ type: "text", text: "LONG TECHNICAL ANSWER SHOULD NOT APPEAR" }] },
      ],
      generate: async (input) => {
        gen += 1
        prompt = input.prompt
        return { text: '{"prefs":{"music":"jazz"}}' }
      },
    }
    const res = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(res.ok, true, res.note)
    assert.equal(gen, 1)
    assert.match(prompt, /I like jazz/)
    assert.doesNotMatch(prompt, /LONG TECHNICAL ANSWER SHOULD NOT APPEAR/)
  })

  await test("assistant-only context is skipped (no user evidence)", async () => {
    const sid = uid("assistant_only")
    let gen = 0
    const host = {
      context: async () => [
        { type: "assistant", content: [{ type: "text", text: "engineering log only" }] },
      ],
      generate: async () => {
        gen += 1
        return { text: '{"persona":"should-not-apply"}' }
      },
    }
    const res = await rpc.runMirrorNow(host, opts(), sid)
    assert.equal(res.ok, false)
    assert.equal(res.state, "skipped")
    assert.match(res.note, /no user evidence/)
    assert.equal(gen, 0)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

main()
  .catch((err) => {
    console.error(err && err.stack ? err.stack : String(err))
    process.exitCode = 1
  })
  .finally(() => {
    try {
      fs.rmSync(OUT, { recursive: true, force: true })
    } catch {
      /* best-effort cleanup */
    }
  })
